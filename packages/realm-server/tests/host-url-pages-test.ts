import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  bumpPubliclyReadablePrerenderEpoch,
  logger,
  param,
  prerenderHtmlReconcile,
  query,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type {
  DefinitionLookup,
  IndexWriter,
  Prerenderer,
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmPermissions,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import {
  setHostRouteTelemetrySink,
  type HostRouteTelemetryEvent,
} from '../lib/host-route-telemetry.ts';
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
import { FakeMediaCacheAdapter } from './helpers/fake-media-cache-adapter.ts';
import { colorCoverage } from './helpers/png.ts';

// Pages served on host URLs, from three realms:
// - Governed: only its owner may read it, and its policy, in the Org realm,
//   opens its Home cards to visitors who aren't signed in, and nothing else.
//   A routing rule serves its About card at `/about`, a card id route
//   serves the cards under `docs/` at `/docs/:id`, and another serves the
//   cards under `team/` at `/people/:id`. It is served at the root of one
//   host.
// - Open: everyone may read it. A field match serves its Member cards at
//   `/people/:slug`. It is served at the root of its canonical host, and
//   under a path prefix on another host.
// - Plain: everyone may read it, and its config has no routing rules. It is
//   served at the root of one host.
const GOVERNED = 'http://127.0.0.1:4444/governed-site/';
const OPEN = 'http://127.0.0.1:4444/open-site/';
const PLAIN = 'http://127.0.0.1:4444/plain-site/';
const ORG = 'http://127.0.0.1:4444/org/';
const GOVERNED_POLICY = `${ORG}policies/governed-site`;
const OWNER = '@owner:localhost';

const GOVERNED_HOST = 'governed.localhost';
const OPEN_HOST = 'open.localhost';
const PLAIN_HOST = 'plain.localhost';
const SPACE_HOST = 'space.localhost';
const SPACE_PREFIX = '/shop/';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const HOME_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1 data-headline><@fields.headline /></h1>
      </template>
    };
  }
`;

const SECRET_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Secret extends CardDef {
    @field note = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <p data-note><@fields.note /></p>
      </template>
    };
  }
`;

// A Home that links to four cards and shows each.
const FRONT_MODULE = `
  import { field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
  import { Home } from "./home";
  export class Front extends Home {
    @field kept = linksTo(() => CardDef);
    @field pick = linksTo(() => CardDef);
    @field vaulted = linksTo(() => CardDef);
    @field elsewhere = linksTo(() => CardDef);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1 data-headline><@fields.headline /></h1>
        <div data-kept><@fields.kept @format="isolated" /></div>
        <div data-pick><@fields.pick @format="isolated" /></div>
        <div data-vaulted><@fields.vaulted @format="isolated" /></div>
        <div data-elsewhere><@fields.elsewhere @format="isolated" /></div>
      </template>
    };
  }
`;

// A Home whose module visitors who aren't signed in may not load.
const VAULT_MODULE = `
  import { Component } from "@cardstack/base/card-api";
  import { Home } from "./home";
  export class Vault extends Home {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <p data-vault><@fields.headline /></p>
      </template>
    };
  }
`;

// A Home that finds cards with query fields: the site's Homes, which visitors
// may search, and its Secrets, which they may not. Each holds one card of what
// its query matches.
const SHELF_MODULE = `
  import { field, linksToMany } from "@cardstack/base/card-api";
  import { Home } from "./home";
  import { Secret } from "./secret";
  export class Shelf extends Home {
    @field homes = linksToMany(() => Home, { query: { page: { size: 1 } } });
    @field secrets = linksToMany(() => Secret, {
      query: { page: { size: 1 } },
    });
  }
`;

// A Home whose type's `read` projects its salary out of the document a
// visitor's read returns.
const REPORT_MODULE = `
  import { contains, field, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation, bxl } from "@cardstack/base/operations";
  import { Home } from "./home";
  export class Report extends Home {
    @field salary = contains(StringField);
    @operation static read = {
      base: 'read',
      output: bxl\`{data: {type: "card", id: .data.id, attributes: {headline: .data.attributes.headline}, meta: .data.meta}}\`,
    };
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1 data-headline><@fields.headline /></h1>
        <p data-salary><@fields.salary /></p>
      </template>
    };
  }
`;

// A card whose data is read without a failure, and whose template throws
// when it renders.
const THROWER_MODULE = `
  import { CardDef, Component } from "@cardstack/base/card-api";
  export class Thrower extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      get boom() {
        throw new Error('this template always fails');
      }
      <template>
        <p>{{this.boom}}</p>
      </template>
    };
  }
`;

// A card whose isolated template draws a magenta block where it links to a
// card, and whose declared `poster` capture is a picture of that template,
// so the picture shows whether the render that drew it could read the link.
const POSTER_MODULE = `
  import { contains, field, linksTo, CardDef, Component, type CaptureSpec } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Poster extends CardDef {
    @field headline = contains(StringField);
    @field memo = linksTo(() => CardDef);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <div class="poster">
          {{#if @model.memo}}<div class="memo"></div>{{/if}}
        </div>
        <style scoped>
          .poster {
            width: 100vw;
            height: 100vh;
            background: rgb(255, 255, 255);
          }
          .memo {
            width: 100%;
            height: 50%;
            background: rgb(255, 0, 254);
          }
        </style>
      </template>
    };
    static captures: Record<string, CaptureSpec> = {
      poster: { format: 'isolated', width: 200, height: 100, useAsThumbnail: true },
    };
  }
`;
const MAGENTA: [number, number, number] = [255, 0, 254];

// The governed site's posters: a Home, which its policy opens to visitors,
// and a card it doesn't open. Each declares a capture that shows a magenta
// block where it links to a card.
const BILLBOARD_MODULE = `
  import { field, linksTo, CardDef, Component, type CaptureSpec } from "@cardstack/base/card-api";
  import { Home } from "./home";
  const POSTER: Record<string, CaptureSpec> = {
    poster: { format: 'isolated', width: 200, height: 100, useAsThumbnail: true },
  };
  class PosterView extends Component<typeof Billboard> {
    <template>
      <div class="poster">
        {{#if @model.memo}}<div class="memo"></div>{{/if}}
      </div>
      <style scoped>
        .poster {
          width: 100vw;
          height: 100vh;
          background: rgb(255, 255, 255);
        }
        .memo {
          width: 100%;
          height: 50%;
          background: rgb(255, 0, 254);
        }
      </style>
    </template>
  }
  export class Billboard extends Home {
    @field memo = linksTo(() => CardDef);
    static isolated = PosterView;
    static captures = POSTER;
  }
  export class Placard extends CardDef {
    @field memo = linksTo(() => CardDef);
    static isolated = PosterView;
    static captures = POSTER;
  }
`;

const MEMBER_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Member extends CardDef {
    @field slug = contains(StringField);
    @field name = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <p data-member><@fields.name /></p>
      </template>
    };
  }
`;

// The open site's config: a field match for its Member cards, and the card
// it shows as its 404 page.
function openRealmConfig() {
  let doc = JSON.parse(realmConfigCardJSON({ name: 'Open' }));
  doc.data.attributes.hostRoutingRules = [
    {
      path: '/people/:slug',
      type: { module: './member', name: 'Member' },
      match: { slug: ':slug' },
    },
    { path: '404', card: './lost' },
    { path: '500', card: './oops' },
  ];
  return JSON.stringify(doc);
}

function card(module: string, name: string, attributes: object) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

// The type a module's source is matched on. `GtsFileDef` descends from it.
const TS_FILE_DEF = {
  module: rri('@cardstack/base/ts-file-def'),
  name: 'TsFileDef',
};

// Opens the governed site's Home cards to visitors who aren't signed in, to
// read and to search, and the modules their browser loads to draw them, all
// but the Vault's.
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
        {
          // A card that reads the realm's type summary, which visitors may
          // not read.
          targetType: {
            module: rri('@cardstack/base/workspace'),
            name: 'Workspace',
          },
          grants: [{ operation: 'read', where: 'actor() == "anonymous"' }],
        },
        {
          targetType: TS_FILE_DEF,
          grants: [
            {
              operation: 'readSource',
              where: 'actor() == "anonymous"',
              paths: [
                'home.gts',
                'front.gts',
                'secret.gts',
                'shelf.gts',
                'report.gts',
                'billboard.gts',
              ],
            },
          ],
        },
      ],
    },
    meta: { adoptsFrom: REALM_POLICY },
  },
});

// The governed site's config: its policy, a routing rule that serves the
// About card at `/about`, and card id routes for the cards under `docs/` and
// `team/`.
function governedRealmConfig() {
  let doc = JSON.parse(
    realmConfigCardJSON({ name: 'Governed', policy: GOVERNED_POLICY }),
  );
  doc.data.attributes.hostRoutingRules = [
    { path: '/about' },
    { path: '/docs/:id', card: './docs/:id' },
    { path: '/people/:id', card: './team/:id' },
    // A 404 page that visitors may not read.
    { path: '404', card: './secret' },
    { path: '500', card: './about' },
  ];
  doc.data.relationships = {
    'hostRoutingRules.0.instance': { links: { self: './about' } },
  };
  return JSON.stringify(doc);
}

// The placeholder the prerenderer stores for a default index card it does not
// render in full.
const DEFAULT_INDEX_PLACEHOLDER = `<section data-prerender><div class="boxel-realm-index-shell" data-boxel-realm-index aria-busy="true">Placeholder</div></section>`;

function attr(html: string, tagPattern: RegExp, name: string) {
  let tag = html.match(tagPattern)?.[0];
  return tag?.match(new RegExp(`${name}="([^"]*)"`))?.[1];
}

function hostConfig(html: string): Record<string, any> {
  let content = html.match(
    /<meta name="@cardstack\/host\/config\/environment" content="([^"]*)"/,
  )?.[1];
  return JSON.parse(decodeURIComponent(content ?? '{}'));
}

module(basename(import.meta.filename), function (hooks) {
  // One store for the whole module: the template database's ledger rows name
  // objects its build stored.
  let mediaCacheAdapter = new FakeMediaCacheAdapter();
  let realms: Realm[] = [];
  let server: Server;
  let request: SuperTest<Test>;
  let db: PgAdapter;
  let queuePublisher: QueuePublisher;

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
          realmURL: new URL(GOVERNED),
          fileSystem: {
            'realm.json': governedRealmConfig(),
            'home.gts': HOME_MODULE,
            'secret.gts': SECRET_MODULE,
            'index.json': card('./home', 'Home', {
              headline: 'Governed home',
            }),
            'about.json': card('./home', 'Home', { headline: 'About us' }),
            'broken.json': card('./no-such-module', 'Missing', {}),
            'secret.json': card('./secret', 'Secret', { note: 'Top secret' }),
            'docs/private.json': card('../secret', 'Secret', {
              note: 'Private doc',
            }),
            'notes/release-2.0.json': card('../home', 'Home', {
              headline: 'Release notes',
            }),
            'team/ada.json': card('../home', 'Home', { headline: 'Ada' }),
            'docs/space.json': JSON.stringify({
              data: {
                type: 'card',
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/workspace',
                    name: 'Workspace',
                  },
                },
              },
            }),
            'front.gts': FRONT_MODULE,
            'vault.gts': VAULT_MODULE,
            'front.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { headline: 'Front page' },
                relationships: {
                  // A Home, which visitors may read.
                  kept: { links: { self: './about' } },
                  pick: { links: { self: './secret' } },
                  vaulted: { links: { self: './vault-item' } },
                  // In the Org realm, which visitors may not read.
                  elsewhere: { links: { self: `${ORG}memo` } },
                },
                meta: { adoptsFrom: { module: './front', name: 'Front' } },
              },
            }),
            'vault-item.json': card('./vault', 'Vault', {
              headline: 'Vault content',
            }),
            'shelf.gts': SHELF_MODULE,
            'shelf.json': card('./shelf', 'Shelf', { headline: 'Shelf' }),
            // A Front that links to the Front page, which links to a card
            // whose code visitors may not load.
            'outer.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { headline: 'Outer page' },
                relationships: { kept: { links: { self: './front' } } },
                meta: { adoptsFrom: { module: './front', name: 'Front' } },
              },
            }),
            'billboard.gts': BILLBOARD_MODULE,
            // Each links to a card visitors may not read.
            'billboard.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { headline: 'Billboard' },
                relationships: { memo: { links: { self: './secret' } } },
                meta: {
                  adoptsFrom: { module: './billboard', name: 'Billboard' },
                },
              },
            }),
            'placard.json': JSON.stringify({
              data: {
                type: 'card',
                relationships: { memo: { links: { self: './secret' } } },
                meta: {
                  adoptsFrom: { module: './billboard', name: 'Placard' },
                },
              },
            }),
            'report.gts': REPORT_MODULE,
            'report.json': card('./report', 'Report', {
              headline: 'Quarterly report',
              salary: 'Salary is 9000',
            }),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(OPEN),
          fileSystem: {
            'realm.json': openRealmConfig(),
            'home.gts': HOME_MODULE,
            'notes.md': '# Open notes\n\nThe owner drew this file.\n',
            'member.gts': MEMBER_MODULE,
            'staff/ada.json': card('../member', 'Member', {
              slug: 'ada-lovelace',
              name: 'Ada Lovelace',
            }),
            'index.json': card('./home', 'Home', { headline: 'Open home' }),
            'landing.json': card('./home', 'Home', {
              headline: 'Open landing',
            }),
            'lost.json': card('./home', 'Home', {
              headline: 'Nothing lives here',
            }),
            'oops.json': card('./home', 'Home', {
              headline: 'Something broke here',
            }),
            'thrower.gts': THROWER_MODULE,
            'throws.json': card('./thrower', 'Thrower', {}),
            'poster.gts': POSTER_MODULE,
            // Links to a card in the Org realm, which visitors may not read.
            'poster.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { headline: 'Poster' },
                relationships: { memo: { links: { self: `${ORG}memo` } } },
                meta: { adoptsFrom: { module: './poster', name: 'Poster' } },
              },
            }),
            // A card that fails to render: its module is not in the realm.
            'broken.json': card('./no-such-module', 'Missing', {}),
          },
          permissions: { '*': ['read'], ...ownerOnly },
        },
        {
          realmURL: new URL(PLAIN),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Plain' }),
            'broken.json': card('./no-such-module', 'Missing', {}),
          },
          permissions: { '*': ['read'], ...ownerOnly },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/governed-site.json': GOVERNED_POLICY_CARD,
            'memo.json': card(`${GOVERNED}secret`, 'Secret', {
              note: 'Org memo',
            }),
          },
          permissions: { ...ownerOnly },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      mediaCacheAdapter,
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
      `) ON CONFLICT DO NOTHING`,
    ]);
  }

  async function addHostURLs() {
    await addHostURL(GOVERNED, GOVERNED_HOST, '/', true);
    await addHostURL(OPEN, OPEN_HOST, '/', true);
    await addHostURL(PLAIN, PLAIN_HOST, '/', true);
    await addHostURL(OPEN, SPACE_HOST, SPACE_PREFIX, false);
  }

  // The sites' host URLs are added once their realms have indexed, and the
  // reconcile sweep then renders each of their cards as a visitor who isn't
  // signed in, as it does for a realm that gets its first host URL. A host URL
  // serves only that set.
  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      db = args.dbAdapter;
      await start(args);
      await addHostURLs();
      await reconcilePrerenderedHtml(args.dbAdapter, args.publisher);
      return stop;
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      db = dbAdapter;
      queuePublisher = publisher;
      await start({ dbAdapter, publisher, runner });
      await addHostURLs();
    },
    afterEach: stop,
  });

  async function reconcilePrerenderedHtml(
    dbAdapter: PgAdapter,
    queuePublisher: QueuePublisher,
  ) {
    await prerenderHtmlReconcile({
      reportStatus: () => {},
      log: logger('host-url-pages-test'),
      dbAdapter,
      queuePublisher,
      indexWriter: null as unknown as IndexWriter,
      prerenderer: null as unknown as Prerenderer,
      definitionLookup: null as unknown as DefinitionLookup,
      virtualNetwork: createVirtualNetwork(),
      matrixURL: matrixURL.href,
      matrixServerName: 'localhost',
      getReader: () => {
        throw new Error('the reconcile sweep reads no realm');
      },
      getAuthedFetch: async () => globalThis.fetch,
      createPrerenderAuth: () => '',
    })({} as Parameters<ReturnType<typeof prerenderHtmlReconcile>>[0]);
  }

  function governedRealm() {
    return realms.find((realm) => realm.url === GOVERNED)!;
  }

  function page(path: string, host: string, accept = 'text/html') {
    return request.get(path).set('Host', host).set('Accept', accept);
  }

  // Asks for a page until `served` holds for it, as the render jobs it waits
  // on run in the background.
  async function pageOnceRendered(
    path: string,
    host: string,
    served: (text: string, status: number) => boolean,
  ) {
    let deadline = Date.now() + 60_000;
    for (;;) {
      let response = await page(path, host);
      if (served(response.text, response.status) || Date.now() > deadline) {
        return response;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  test("a page whose card the realm's policy opens to visitors is server-rendered", async function (assert) {
    let response = await page('/', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      /<h1 data-headline[^>]*>[\s\S]*Governed home/.test(response.text),
      "the home card's stored HTML is served",
    );
    assert.false(
      response.text.includes(GOVERNED),
      'the page names no realm URL',
    );
  });

  test('a page is served the markup rendered as a visitor, which leaves out the linked cards they may not read or load, while the realm keeps its own', async function (assert) {
    let response = await page('/front', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      /<h1 data-headline[^>]*>[\s\S]*Front page/.test(response.text),
      "the card's markup is served",
    );
    assert.true(
      response.text.includes('About us'),
      'a linked card visitors may read is in it',
    );
    assert.false(
      response.text.includes('Top secret'),
      'a linked card visitors may not read is not in it',
    );
    assert.false(
      response.text.includes('Vault content'),
      'nor is a linked card whose code they may not load',
    );
    assert.false(
      response.text.includes('Org memo'),
      'nor a linked card in another realm they may not read',
    );
    let [row] = (await query(db, [
      `SELECT isolated_html FROM prerendered_html WHERE url =`,
      param(`${GOVERNED}front.json`),
      `AND type = 'instance'`,
    ])) as { isolated_html: string }[];
    assert.true(
      row.isolated_html.includes('Top secret'),
      "the markup rendered with the realm's own access still shows each",
    );
    assert.true(row.isolated_html.includes('Vault content'));
    assert.true(row.isolated_html.includes('Org memo'));
  });

  test("a visitor's card+json read leaves out the linked cards they may not read or load, and a signed-in reader's keeps them", async function (assert) {
    let path = `${new URL(GOVERNED).pathname}front`;
    let visitor = await request
      .get(path)
      .set('Accept', SupportedMimeType.CardJson);
    assert.strictEqual(visitor.status, 200, visitor.text);
    assert.deepEqual(
      (visitor.body.included ?? []).map((r: { id: string }) =>
        r.id.replace(/^.*\//, ''),
      ),
      ['about'],
      'only the linked card they may read is side-loaded',
    );
    assert.deepEqual(
      Object.keys(visitor.body.data.relationships ?? {}).sort(),
      ['kept'],
      'and only its relationship stays, so each other link reads as empty',
    );

    // Asked for only its links' ids, the read side-loads no linked card, so
    // the relationships alone could name the cards they may not have.
    let idsOnly = await request
      .get(path)
      .set('Accept', SupportedMimeType.CardJson)
      .set('X-Boxel-Link-Shape', 'links-only');
    assert.strictEqual(idsOnly.status, 200, idsOnly.text);
    let idsOnlyIncluded = idsOnly.body.included ?? [];
    assert.deepEqual(
      idsOnlyIncluded,
      [],
      'read for ids only, no linked card is side-loaded',
    );
    let idsOnlyLinks = Object.keys(idsOnly.body.data.relationships ?? {});
    assert.true(
      idsOnlyLinks.includes('kept'),
      'read for ids only, the link to a card they may read stays',
    );
    assert.deepEqual(
      idsOnlyLinks.filter((link) => ['pick', 'vaulted'].includes(link)),
      [],
      'read for ids only, no relationship names a card they may not read or load',
    );

    let owner = await request
      .get(path)
      .set('Accept', SupportedMimeType.CardJson)
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`,
      );
    assert.strictEqual(owner.status, 200, owner.text);
    assert.deepEqual(
      (owner.body.included as { id: string }[])
        .map((r) => r.id.replace(/^.*\//, ''))
        .sort(),
      ['about', 'memo', 'secret', 'vault-item'],
      'the owner is sent each',
    );
  });

  test("a visitor's search leaves out the linked cards they may not read or load, on the realm and across realms, and a signed-in reader's keeps them", async function (assert) {
    // The Front page and the Outer page, which links to the Front page.
    let query = {
      filter: { 'item.on': { module: `${GOVERNED}front`, name: 'Front' } },
      fields: { entry: ['item'] },
    };
    let realmSearch = () =>
      request
        .post(`${new URL(GOVERNED).pathname}_search`)
        .set('Accept', SupportedMimeType.CardJson)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY');
    let federatedSearch = request
      .post('/_federated-search')
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('X-Forwarded-For', '203.0.113.9')
      .send({ ...query, realms: [GOVERNED] });
    let names = (body: { included?: { id: string }[] }) =>
      (body.included ?? []).map((r) => r.id.replace(/^.*\//, '')).sort();
    let frontLinks = (body: {
      included?: { id: string; relationships?: Record<string, unknown> }[];
    }) =>
      Object.keys(
        body.included?.find((r) => r.id === `${GOVERNED}front`)
          ?.relationships ?? {},
      ).sort();

    for (let [route, visitor] of [
      [
        'the realm',
        await realmSearch().set('X-Forwarded-For', '203.0.113.9').send(query),
      ],
      ['across realms', await federatedSearch],
    ] as const) {
      assert.strictEqual(visitor.status, 200, visitor.text);
      assert.deepEqual(
        names(visitor.body),
        ['about', 'front', 'outer'],
        `searching ${route}, both rows stay, the Front page though it is also a linked card, and only the linked card they may read is side-loaded`,
      );
      assert.deepEqual(
        frontLinks(visitor.body),
        ['kept'],
        `searching ${route}, only its relationship stays, so each other link reads as empty`,
      );
    }

    // Asked for only its links' ids, the search side-loads no linked card, so
    // the relationships alone could name the cards they may not have.
    for (let [route, visitor] of [
      [
        'the realm',
        await realmSearch()
          .set('X-Forwarded-For', '203.0.113.9')
          .set('X-Boxel-Link-Shape', 'links-only')
          .send(query),
      ],
      [
        'across realms',
        await request
          .post('/_federated-search')
          .set('Accept', SupportedMimeType.CardJson)
          .set('Content-Type', 'application/json')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('X-Forwarded-For', '203.0.113.9')
          .set('X-Boxel-Link-Shape', 'links-only')
          .send({ ...query, realms: [GOVERNED] }),
      ],
    ] as const) {
      assert.strictEqual(visitor.status, 200, visitor.text);
      assert.deepEqual(
        names(visitor.body),
        ['front', 'outer'],
        `searching ${route} for ids only, only the rows are sent`,
      );
      let links = frontLinks(visitor.body);
      assert.true(
        links.includes('kept'),
        `searching ${route} for ids only, the link to a card they may read stays`,
      );
      assert.deepEqual(
        links.filter((link) => ['pick', 'vaulted'].includes(link)),
        [],
        `searching ${route} for ids only, no relationship names a card they may not read or load`,
      );
    }

    let owner = await realmSearch()
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`,
      )
      .send(query);
    assert.strictEqual(owner.status, 200, owner.text);
    assert.deepEqual(
      names(owner.body),
      ['about', 'front', 'memo', 'outer', 'secret', 'vault-item'],
      'the owner is sent each',
    );
    assert.deepEqual(frontLinks(owner.body), [
      'elsewhere',
      'kept',
      'pick',
      'vaulted',
    ]);
  });

  test("a visitor's search answers its rows' query fields with what their own search finds, count included", async function (assert) {
    let query = {
      filter: { 'item.on': { module: `${GOVERNED}shelf`, name: 'Shelf' } },
      fields: { entry: ['item'] },
    };
    type Body = {
      included?: {
        id: string;
        relationships?: Record<string, { meta?: { total?: number } }>;
      }[];
    };
    let total = (body: Body, name: string) =>
      body.included?.find((r) => r.id === `${GOVERNED}shelf`)?.relationships?.[
        name
      ]?.meta?.total;
    let realmSearch = () =>
      request
        .post(`${new URL(GOVERNED).pathname}_search`)
        .set('Accept', SupportedMimeType.CardJson)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY');

    let owner = await realmSearch()
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`,
      )
      .send(query);
    assert.strictEqual(owner.status, 200, owner.text);
    assert.strictEqual(total(owner.body, 'secrets'), 2);
    let ownerHomes = total(owner.body, 'homes');
    assert.true((ownerHomes ?? 0) > 1, 'the owner is told several Homes match');

    for (let [route, visitor] of [
      [
        'the realm',
        await realmSearch().set('X-Forwarded-For', '203.0.113.9').send(query),
      ],
      [
        'across realms',
        await request
          .post('/_federated-search')
          .set('Accept', SupportedMimeType.CardJson)
          .set('Content-Type', 'application/json')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('X-Forwarded-For', '203.0.113.9')
          .send({ ...query, realms: [GOVERNED] }),
      ],
    ] as const) {
      assert.strictEqual(visitor.status, 200, visitor.text);
      assert.strictEqual(
        total(visitor.body, 'secrets'),
        0,
        `searching ${route}, a visitor, who may not search Secrets, is told none match`,
      );
      assert.strictEqual(
        total(visitor.body, 'homes'),
        ownerHomes,
        `searching ${route}, a visitor, who may search Homes, is told as many`,
      );
    }
  });

  test("a visitor's card+json read answers its query fields with what their own search finds, count included", async function (assert) {
    let path = `${new URL(GOVERNED).pathname}shelf`;
    let field = (
      body: {
        data: {
          relationships?: Record<
            string,
            { data?: unknown[]; meta?: { total?: number } }
          >;
        };
      },
      name: string,
    ) => body.data.relationships?.[name];

    let owner = await request
      .get(path)
      .set('Accept', SupportedMimeType.CardJson)
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`,
      );
    assert.strictEqual(owner.status, 200, owner.text);
    assert.strictEqual(
      field(owner.body, 'secrets')?.meta?.total,
      2,
      'the owner is told both Secrets match, though the page holds one',
    );

    let visitor = await request
      .get(path)
      .set('Accept', SupportedMimeType.CardJson);
    assert.strictEqual(visitor.status, 200, visitor.text);
    assert.deepEqual(
      field(visitor.body, 'secrets')?.data,
      [],
      'a visitor, who may not search Secrets, is sent none',
    );
    assert.strictEqual(
      field(visitor.body, 'secrets')?.meta?.total,
      0,
      'and is told none match, not how many the realm holds',
    );
    let ownerHomes = field(owner.body, 'homes')?.meta?.total;
    assert.true((ownerHomes ?? 0) > 1, 'the owner is told several Homes match');
    assert.strictEqual(
      field(visitor.body, 'homes')?.meta?.total,
      ownerHomes,
      'a visitor, who may search Homes, is told as many',
    );
  });

  test("the realm's host routes answer a visitor where its policy opens a card to them, without their warnings, and a signed-in non-member as a realm with none", async function (assert) {
    let path = `${new URL(GOVERNED).pathname}_host-routes`;
    let owner = await request
      .get(path)
      .set('Accept', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`,
      );
    assert.strictEqual(owner.status, 200, owner.text);

    let visitor = await request.get(path).set('Accept', 'application/json');
    assert.strictEqual(visitor.status, 200, visitor.text);
    assert.deepEqual(
      visitor.body.routes,
      owner.body.routes,
      'a visitor is sent the routes a host page carries',
    );
    assert.deepEqual(visitor.body.warnings, [], 'and none of their warnings');

    let stranger = await request
      .get(path)
      .set('Accept', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), '@stranger:localhost', [])}`,
      );
    assert.strictEqual(stranger.status, 404, stranger.text);
  });

  test("the realm's info answers a visitor where its policy opens a card to them, and only with how it presents itself", async function (assert) {
    let info = await request
      .get(`${new URL(GOVERNED).pathname}_info`)
      .set('Accept', SupportedMimeType.RealmInfo);
    assert.strictEqual(info.status, 200, info.text);
    assert.strictEqual(info.body.data.attributes.name, 'Governed');
    assert.strictEqual(info.body.data.attributes.visibility, 'private');
    assert.strictEqual(info.body.data.attributes.lastPublishedAt, null);

    let org = await request
      .get(`${new URL(ORG).pathname}_info`)
      .set('Accept', SupportedMimeType.RealmInfo);
    assert.strictEqual(
      org.status,
      401,
      'a realm that opens nothing to visitors still asks them to sign in',
    );
  });

  test('a page whose card reads something visitors may not read is server-rendered without it', async function (assert) {
    let response = await page('/docs/space', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      response.text.includes('This space holds cards'),
      "the card's markup rendered as a visitor is served",
    );
  });

  test("a page whose card's own code visitors may not load answers as not found", async function (assert) {
    let response = await page('/vault-item', GOVERNED_HOST);

    assert.strictEqual(response.status, 404, response.text.slice(0, 300));
    assert.false(
      response.text.includes('Vault content'),
      "the card's markup is not served",
    );
  });

  test("a change to the realm's policy, stored in another realm, stops the markup rendered for visitors being served at once", async function (assert) {
    let before = await page('/front', GOVERNED_HOST);
    assert.true(before.text.includes('Front page'), 'served before');

    // The same grants, written in a different order.
    let policy = JSON.parse(GOVERNED_POLICY_CARD);
    policy.data.attributes.rules.reverse();
    let org = realms.find((realm) => realm.url === ORG)!;
    await org.write('policies/governed-site.json', JSON.stringify(policy));
    await org.indexing();

    let after = await page('/front', GOVERNED_HOST);
    assert.strictEqual(after.status, 200);
    assert.false(
      after.text.includes('Front page'),
      'the page renders in the browser until its markup is rendered again',
    );

    await reconcilePrerenderedHtml(db, queuePublisher);
    let again = await pageOnceRendered('/front', GOVERNED_HOST, (text) =>
      text.includes('Front page'),
    );
    assert.true(
      again.text.includes('Front page'),
      'the reconcile sweep renders it again',
    );
    assert.false(again.text.includes('Top secret'));
  });

  test('a page whose card links to a card that links to one visitors may not load is server-rendered without that link', async function (assert) {
    let response = await page('/outer', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      /<h1 data-headline[^>]*>[\s\S]*Outer page/.test(response.text),
      "the card's markup rendered as a visitor is served",
    );
    assert.true(
      response.text.includes('Front page'),
      'the linked card is drawn',
    );
    assert.false(
      response.text.includes('Vault content'),
      "the linked card's link to code visitors may not load is left out",
    );
  });

  test("a page whose card's type projects a visitor's read gets no markup rendered for visitors", async function (assert) {
    let response = await page('/report', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.false(
      response.text.includes('Quarterly report'),
      'the page renders in the browser, from the projected document',
    );
    assert.false(
      response.text.includes('Salary is 9000'),
      'what the projection leaves out is not served',
    );
  });

  test('a second host URL keeps the markup rendered for visitors served, and a realm getting one back after having none stops it', async function (assert) {
    let before = await page('/front', GOVERNED_HOST);
    assert.true(before.text.includes('Front page'), 'served before');

    await addHostURL(GOVERNED, 'governed-custom.localhost', '/', false);
    let withSecond = await page('/front', GOVERNED_HOST);
    assert.true(
      withSecond.text.includes('Front page'),
      'a second host URL changes nothing a visitor may read',
    );

    // Nothing moves the epoch while a realm has no host URL, so a copy made
    // before it last had none may be stale.
    await query(db, [
      `DELETE FROM realm_host_urls WHERE realm_id =`,
      param(await realmIdFor(GOVERNED)),
    ]);
    await addHostURL(GOVERNED, GOVERNED_HOST, '/', true);

    let after = await page('/front', GOVERNED_HOST);
    assert.strictEqual(after.status, 200);
    assert.false(
      after.text.includes('Front page'),
      'the page renders in the browser until its markup is rendered again',
    );
  });

  test('a policy change whose epoch move the index pass missed is made by the reconcile sweep', async function (assert) {
    let epoch = async () => {
      let [row] = (await query(db, [
        `SELECT epoch FROM realm_publicly_readable_prerender_epoch WHERE realm_url =`,
        param(GOVERNED),
      ])) as { epoch: number | string }[];
      return Number(row.epoch);
    };
    let before = await epoch();

    // What the realm's epoch row holds when a pass committed a policy change
    // and its check after the commit failed: the fingerprint of the policy
    // before it.
    await query(db, [
      `UPDATE realm_publicly_readable_prerender_epoch SET policy_fingerprint = 'before the change' WHERE realm_url =`,
      param(GOVERNED),
    ]);

    await reconcilePrerenderedHtml(db, queuePublisher);

    assert.true((await epoch()) > before, 'the sweep moves the epoch');
    let after = await epoch();
    await reconcilePrerenderedHtml(db, queuePublisher);
    assert.strictEqual(
      await epoch(),
      after,
      'and records the fingerprint, so the next sweep moves nothing',
    );
  });

  test("a page whose card's own code the realm's policy stops visitors loading answers as not found once its markup is rendered again", async function (assert) {
    let org = realms.find((realm) => realm.url === ORG)!;
    let writePolicy = async (paths: string[]) => {
      let policy = JSON.parse(GOVERNED_POLICY_CARD);
      policy.data.attributes.rules[2].grants[0].paths = paths;
      await org.write('policies/governed-site.json', JSON.stringify(policy));
      await org.indexing();
      await reconcilePrerenderedHtml(db, queuePublisher);
    };

    // Rendered again while visitors may load the card's module, so the tab
    // that renders as them has loaded it.
    await writePolicy(['front.gts', 'home.gts', 'secret.gts', 'shelf.gts']);
    let before = await pageOnceRendered('/front', GOVERNED_HOST, (text) =>
      text.includes('Front page'),
    );
    assert.true(before.text.includes('Front page'), 'served before');

    await writePolicy(['home.gts', 'secret.gts', 'shelf.gts']);
    let after = await pageOnceRendered(
      '/front',
      GOVERNED_HOST,
      (text, status) => status === 404 || text.includes('Front page'),
    );
    assert.strictEqual(after.status, 404, after.text.slice(0, 300));
    assert.false(
      after.text.includes('Front page'),
      "the card's markup is not served",
    );
  });

  test("a card visitors could read becoming one they can't stops every page's markup rendered for visitors being served", async function (assert) {
    let before = await page('/front', GOVERNED_HOST);
    assert.true(before.text.includes('Front page'), 'served before');

    // Another card could show this one through a search, which records no
    // dependency on it, so the realm's whole set stops being served.
    await governedRealm().write(
      'team/ada.json',
      card('../secret', 'Secret', { note: 'Ada' }),
    );
    let after = await pageOnceRendered(
      '/front',
      GOVERNED_HOST,
      (text) => !text.includes('Front page'),
    );
    assert.false(
      after.text.includes('Front page'),
      'the page renders in the browser until its markup is rendered again',
    );
  });

  test("a card visitors could read becoming one they can't, by an edit that also breaks its render, stops every page's markup rendered for visitors being served", async function (assert) {
    let before = await page('/front', GOVERNED_HOST);
    assert.true(before.text.includes('Front page'), 'served before');

    // A type visitors may not read, from a module that isn't there, so the
    // card's render fails as it becomes one they can't read.
    await governedRealm().write(
      'team/ada.json',
      card('../no-such-module', 'Missing', { headline: 'Ada' }),
    );
    let after = await pageOnceRendered(
      '/front',
      GOVERNED_HOST,
      (text) => !text.includes('Front page'),
    );
    assert.false(
      after.text.includes('Front page'),
      'the page renders in the browser until its markup is rendered again',
    );
  });

  test("a visitor's search stops being served the markup rendered for visitors as soon as the realm's epoch moves", async function (assert) {
    let search = () =>
      request
        .post('/_federated-search')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('X-Forwarded-For', '203.0.113.9')
        .send({
          filter: { 'item.on': { module: `${OPEN}home`, name: 'Home' } },
          fields: { entry: ['html'] },
          realms: [OPEN],
        });
    let markup = (text: string) =>
      (
        (JSON.parse(text).included ?? []) as {
          type: string;
          attributes?: { html?: string | null };
        }[]
      ).filter(
        (resource) => resource.type === 'html' && resource.attributes?.html,
      ).length;

    let before = await search();
    assert.strictEqual(before.status, 200, before.text);
    assert.true(markup(before.text) > 0, 'served the markup before');

    await bumpPubliclyReadablePrerenderEpoch(db, OPEN);
    let after = await search();
    assert.strictEqual(after.status, 200, after.text);
    assert.strictEqual(
      markup(after.text),
      0,
      'the markup rendered before the move is not served, though the search was just answered',
    );
  });

  test("a visitor's card+html read is served the markup rendered for visitors, and none once the realm's epoch moves, while a signed-in reader keeps the realm's own", async function (assert) {
    await query(db, [
      `UPDATE prerendered_html
          SET isolated_html = '<p>Realm markup</p>',
              publicly_readable_prerender_isolated_html = '<p>Visitor markup</p>'
        WHERE url =`,
      param(`${OPEN}landing.json`),
      `AND type = 'instance'`,
    ]);
    let read = (authorization?: string, ifNoneMatch?: string) => {
      let req = request
        .get(`${new URL(OPEN).pathname}landing?format=isolated&fields=html`)
        .set('Accept', SupportedMimeType.CardHtml);
      if (authorization) req = req.set('Authorization', authorization);
      if (ifNoneMatch) req = req.set('If-None-Match', ifNoneMatch);
      return req;
    };
    let markup = (text: string) =>
      (
        (JSON.parse(text).included ?? []) as {
          type: string;
          attributes?: { html?: string | null };
        }[]
      )
        .filter((resource) => resource.type === 'html')
        .map((resource) => resource.attributes?.html ?? '')
        .join('');

    let visitor = await read();
    assert.strictEqual(visitor.status, 200, visitor.text);
    assert.true(markup(visitor.text).includes('Visitor markup'));
    assert.false(markup(visitor.text).includes('Realm markup'));

    let owner = await read(
      `Bearer ${createJWT(realms.find((realm) => realm.url === OPEN)!, OWNER, [
        'read',
        'write',
        'realm-owner',
      ])}`,
    );
    assert.strictEqual(owner.status, 200, owner.text);
    assert.true(markup(owner.text).includes('Realm markup'));
    assert.notStrictEqual(
      owner.headers.etag,
      visitor.headers.etag,
      "the realm's own markup and the visitor's have different validators",
    );

    await bumpPubliclyReadablePrerenderEpoch(db, OPEN);
    let after = await read();
    assert.strictEqual(after.status, 200, after.text);
    assert.strictEqual(
      markup(after.text),
      '',
      'the markup rendered before the move is not served',
    );

    // The copy rendered again under the new epoch, at the same generation.
    await query(db, [
      `UPDATE prerendered_html
          SET publicly_readable_prerender_isolated_html = '<p>Revised visitor markup</p>',
              publicly_readable_prerender_epoch =
                (SELECT epoch FROM realm_publicly_readable_prerender_epoch WHERE realm_url =`,
      param(OPEN),
      `)
        WHERE url =`,
      param(`${OPEN}landing.json`),
      `AND type = 'instance'`,
    ]);
    let rendered = await read(undefined, visitor.headers.etag);
    assert.strictEqual(
      rendered.status,
      200,
      'the validator issued before the move does not match',
    );
    assert.true(markup(rendered.text).includes('Revised visitor markup'));
    assert.true(
      /\bAuthorization\b/.test(rendered.headers.vary ?? ''),
      'a shared cache keys the body on the credential',
    );

    // A realm with no host URL holds no copy rendered as a visitor, so such
    // a caller reads the realm's own markup.
    await query(db, [
      `DELETE FROM realm_host_urls WHERE realm_id =`,
      param(await realmIdFor(OPEN)),
    ]);
    let unhosted = await read();
    assert.strictEqual(unhosted.status, 200, unhosted.text);
    assert.true(markup(unhosted.text).includes('Realm markup'));
  });

  // Asks for a capture until it answers anything but the 404 of a capture
  // not drawn yet, as the render jobs that draw it run in the background.
  async function captureOnceServed(
    path: string,
    { host, authorization }: { host?: string; authorization?: string } = {},
  ) {
    let deadline = Date.now() + 60_000;
    for (;;) {
      let req = request.get(path);
      if (host) req = req.set('Host', host);
      if (authorization) req = req.set('Authorization', authorization);
      let response = await req;
      if (response.status !== 404 || Date.now() > deadline) {
        return response;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // How much of a served capture is the poster's magenta block, read from
  // the bytes its ETag names. An object key is hex, and a host URL marks the
  // ETag with a suffix after a `.` that names its translation.
  function magentaCoverage(etag: string | undefined) {
    let objectKey = (etag ?? '').replace(/"/g, '').split('.')[0];
    let bytes = mediaCacheAdapter.objects.get(objectKey);
    if (!bytes) {
      throw new Error(`the store holds no capture named by ETag ${etag}`);
    }
    return colorCoverage(Buffer.from(bytes).toString('base64'), MAGENTA);
  }

  function ownerOfOpen() {
    return `Bearer ${createJWT(realms.find((realm) => realm.url === OPEN)!, OWNER, ['read', 'write', 'realm-owner'])}`;
  }

  const POSTER_CAPTURE = `${new URL(OPEN).pathname}_capture/poster?name=poster`;

  test("a page's og:image is its card's capture drawn as a visitor, which leaves out the linked cards they may not read, while a signed-in reader is served the realm's own", async function (assert) {
    let response = await pageOnceRendered('/poster', OPEN_HOST, (text) =>
      text.includes('og:image'),
    );
    let ogImage = attr(
      response.text,
      /<meta property="og:image"[^>]*>/,
      'content',
    );
    assert.true(
      Boolean(ogImage?.includes('_capture/poster?name=poster')),
      `the page's og:image is the card's poster capture: ${ogImage}`,
    );
    let url = new URL(ogImage!);
    let visitor = await captureOnceServed(`${url.pathname}${url.search}`, {
      host: url.host,
    });
    assert.strictEqual(visitor.status, 200, 'a visitor is served a capture');
    assert.strictEqual(
      magentaCoverage(visitor.headers.etag),
      0,
      'the picture a visitor gets leaves out the card they may not read',
    );
    assert.true(
      /\bAuthorization\b/.test(visitor.headers.vary ?? ''),
      'a shared cache keys the picture on the credential',
    );

    let owner = await captureOnceServed(POSTER_CAPTURE, {
      authorization: ownerOfOpen(),
    });
    assert.strictEqual(owner.status, 200, owner.text);
    assert.true(
      magentaCoverage(owner.headers.etag) > 0.2,
      "the realm's own picture, which a signed-in reader gets, shows it",
    );
  });

  test("a visitor is served no capture of a card whose render as a visitor made no copy or once the realm's epoch moves, and the realm's own once it has no host URL", async function (assert) {
    let visitor = await captureOnceServed(POSTER_CAPTURE);
    assert.strictEqual(visitor.status, 200, 'a visitor is served a capture');
    assert.strictEqual(magentaCoverage(visitor.headers.etag), 0);

    // A render as a visitor that made no copy, under the current epoch.
    await query(db, [
      `UPDATE prerendered_html SET publicly_readable_prerender_status = 'error' WHERE url =`,
      param(`${OPEN}poster.json`),
      `AND type = 'instance'`,
    ]);
    let failed = await request.get(POSTER_CAPTURE);
    assert.strictEqual(
      failed.status,
      404,
      'a picture whose render made no copy is not served',
    );

    await bumpPubliclyReadablePrerenderEpoch(db, OPEN);
    let after = await request.get(POSTER_CAPTURE);
    assert.strictEqual(
      after.status,
      404,
      'the picture drawn before the move is not served',
    );
    let owner = await request
      .get(POSTER_CAPTURE)
      .set('Authorization', ownerOfOpen());
    assert.strictEqual(owner.status, 200, 'a signed-in reader still is');
    assert.true(magentaCoverage(owner.headers.etag) > 0.2);

    // A realm with no host URL draws nothing as a visitor, so such a caller
    // is served the realm's own picture.
    await query(db, [
      `DELETE FROM realm_host_urls WHERE realm_id =`,
      param(await realmIdFor(OPEN)),
    ]);
    let unhosted = await request.get(POSTER_CAPTURE);
    assert.strictEqual(unhosted.status, 200, unhosted.text);
    assert.true(magentaCoverage(unhosted.headers.etag) > 0.2);
  });

  function ownerOfGoverned() {
    return `Bearer ${createJWT(governedRealm(), OWNER, ['read', 'write', 'realm-owner'])}`;
  }

  const GOVERNED_PATH = new URL(GOVERNED).pathname;
  const BILLBOARD_CAPTURE = `${GOVERNED_PATH}_capture/billboard?name=poster`;

  test("a page's og:image in a realm whose policy alone opens its card to visitors is served to them, drawn as a visitor, while a signed-in reader is served the realm's own", async function (assert) {
    let response = await pageOnceRendered('/billboard', GOVERNED_HOST, (text) =>
      text.includes('og:image'),
    );
    let ogImage = attr(
      response.text,
      /<meta property="og:image"[^>]*>/,
      'content',
    );
    assert.true(
      Boolean(ogImage?.includes('_capture/billboard?name=poster')),
      `the page's og:image is the card's poster capture: ${ogImage}`,
    );
    let url = new URL(ogImage!);
    let visitor = await captureOnceServed(`${url.pathname}${url.search}`, {
      host: url.host,
    });
    assert.strictEqual(
      visitor.status,
      200,
      `a visitor is served a capture: ${visitor.status} ${visitor.text}`,
    );
    assert.strictEqual(
      magentaCoverage(visitor.headers.etag),
      0,
      'the picture a visitor gets leaves out the card they may not read',
    );
    let direct = await request.get(BILLBOARD_CAPTURE);
    assert.strictEqual(direct.status, 200, 'and on the realm URL too');
    assert.strictEqual(magentaCoverage(direct.headers.etag), 0);
    assert.true(
      /\bAuthorization\b/.test(direct.headers.vary ?? ''),
      'a shared cache keys the picture on the credential',
    );

    let owner = await captureOnceServed(BILLBOARD_CAPTURE, {
      authorization: ownerOfGoverned(),
    });
    assert.strictEqual(owner.status, 200, owner.text);
    assert.true(
      magentaCoverage(owner.headers.etag) > 0.2,
      "the realm's own picture, which a signed-in reader gets, shows it",
    );
  });

  test("a visitor is served no capture in a realm whose policy alone opens it but a card it doesn't open, by parameters, or to a signed-in non-member", async function (assert) {
    // The realm's own pictures exist for each of these.
    let ownersPlacard = await captureOnceServed(
      `${GOVERNED_PATH}_capture/placard?name=poster`,
      { authorization: ownerOfGoverned() },
    );
    assert.strictEqual(ownersPlacard.status, 200, ownersPlacard.text);
    let visitorsBillboard = await captureOnceServed(BILLBOARD_CAPTURE);
    assert.strictEqual(visitorsBillboard.status, 200);

    let placard = await request.get(
      `${GOVERNED_PATH}_capture/placard?name=poster`,
    );
    assert.strictEqual(
      placard.status,
      404,
      "a card the realm's policy doesn't open has no picture for visitors",
    );
    assert.true(
      String(placard.headers.vary).includes('Authorization'),
      `a reader whose browser first asked without a credential is not answered from this: ${placard.headers.vary}`,
    );
    let byParameters = await request.get(
      `${GOVERNED_PATH}_capture/billboard?format=isolated&width=200&height=100`,
    );
    assert.strictEqual(
      byParameters.status,
      404,
      'a capture asked for by its parameters is drawn as the realm, so it is not served to a visitor',
    );
    let nonMember = await request
      .get(BILLBOARD_CAPTURE)
      .set(
        'Authorization',
        `Bearer ${createJWT(governedRealm(), '@stranger:localhost', [])}`,
      );
    assert.strictEqual(
      nonMember.status,
      404,
      'a signed-in caller who may not read the realm is served nothing',
    );
  });

  test("a visitor is served no capture once the realm's policy stops opening its card to them, while a signed-in reader still is", async function (assert) {
    let before = await captureOnceServed(BILLBOARD_CAPTURE);
    assert.strictEqual(before.status, 200, 'served before');

    // The same policy without the grants that open Home cards to visitors.
    let policy = JSON.parse(GOVERNED_POLICY_CARD);
    policy.data.attributes.rules = policy.data.attributes.rules.filter(
      (rule: { targetType?: { name?: string } }) =>
        rule.targetType?.name !== 'Home',
    );
    let org = realms.find((realm) => realm.url === ORG)!;
    await org.write('policies/governed-site.json', JSON.stringify(policy));
    await org.indexing();

    // The policy still opens Workspace cards to visitors, so they are let in
    // to ask, and answered as for a picture that doesn't exist.
    let after = await request.get(BILLBOARD_CAPTURE);
    assert.strictEqual(
      after.status,
      404,
      'the picture drawn while the card was open is not served',
    );

    // Waits for the card's render as a visitor under the realm's new epoch,
    // which ends without a copy, since visitors may no longer read it.
    await reconcilePrerenderedHtml(db, queuePublisher);
    let deadline = Date.now() + 60_000;
    for (;;) {
      let [row] = (await query(db, [
        `SELECT ph.publicly_readable_prerender_status AS status
           FROM prerendered_html ph
           JOIN realm_publicly_readable_prerender_epoch e ON e.realm_url =`,
        param(GOVERNED),
        `WHERE ph.url =`,
        param(`${GOVERNED}billboard.json`),
        `AND ph.type = 'instance'
           AND ph.publicly_readable_prerender_epoch = e.epoch`,
      ])) as { status: string | null }[];
      if (row || Date.now() > deadline) {
        assert.notStrictEqual(
          row?.status,
          'rendered',
          'the render as a visitor under the new policy makes no copy',
        );
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    let later = await request.get(BILLBOARD_CAPTURE);
    assert.strictEqual(
      later.status,
      404,
      'nor once the realm has rendered its cards as a visitor again',
    );

    let owner = await request
      .get(BILLBOARD_CAPTURE)
      .set('Authorization', ownerOfGoverned());
    assert.strictEqual(owner.status, 200, 'a signed-in reader still is');
    assert.true(magentaCoverage(owner.headers.etag) > 0.2);
  });

  test("a file's page on a host URL is served no stored markup, since only the realm's own rendering of it exists", async function (assert) {
    let [row] = (await query(db, [
      `SELECT isolated_html FROM prerendered_html WHERE url =`,
      param(`${OPEN}notes.md`),
      `AND type = 'file'`,
    ])) as { isolated_html: string | null }[];
    assert.true(
      Boolean(row?.isolated_html?.includes('The owner drew this file')),
      "the realm's own rendering of the file holds its markup",
    );

    let response = await page('/notes.md', OPEN_HOST);
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.false(
      response.text.includes('The owner drew this file'),
      'the page renders in the browser as the visitor',
    );

    let read = await request
      .get(`${new URL(OPEN).pathname}notes.md?format=isolated&fields=html`)
      .set('Accept', SupportedMimeType.FileMetaHtml);
    assert.strictEqual(read.status, 200, read.text);
    assert.false(
      read.text.includes('The owner drew this file'),
      "a signed-out file-meta+html read is served none of the realm's markup",
    );
  });

  test("a page whose card the realm's policy does not open renders in the browser", async function (assert) {
    let response = await page('/secret', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.false(
      response.text.includes('Top secret'),
      "the card's stored HTML is not served",
    );
    assert.false(
      response.text.includes('data-boxel-scoped-css'),
      "the card's scoped CSS is not served",
    );
    assert.true(
      response.text.includes('<title>Boxel</title>'),
      "the card's head is not served",
    );
  });

  test("a card's scoped CSS is served on a host URL only where a visitor may read the card, whether or not its row holds isolated markup", async function (assert) {
    let cssDep = (card: string, css: string) =>
      `${GOVERNED}${card}.gts.${Buffer.from(css, 'utf8').toString('base64')}.glimmer-scoped.css`;
    // The Secret card's row holds scoped CSS and no isolated markup, as a row
    // can after a failed render. The Home card's row holds both, in the copy
    // rendered as a visitor, which is the one a host URL serves.
    await db.execute(
      `UPDATE prerendered_html SET isolated_html = NULL, deps = $1::jsonb
       WHERE url = $2 AND type = 'instance'`,
      {
        bind: [
          JSON.stringify([cssDep('secret', '.secret-marker { top: 0; }')]),
          `${GOVERNED}secret.json`,
        ],
      },
    );
    await db.execute(
      `UPDATE prerendered_html SET publicly_readable_prerender_deps = $1::jsonb
       WHERE url = $2 AND type = 'instance'`,
      {
        bind: [
          JSON.stringify([cssDep('home', '.home-marker { top: 0; }')]),
          `${GOVERNED}index.json`,
        ],
      },
    );

    let refused = await page('/secret', GOVERNED_HOST);
    assert.strictEqual(refused.status, 200, refused.text.slice(0, 300));
    assert.false(
      refused.text.includes('secret-marker'),
      'the scoped CSS of a card visitors may not read is not served',
    );

    let admitted = await page('/', GOVERNED_HOST);
    assert.strictEqual(admitted.status, 200, admitted.text.slice(0, 300));
    assert.true(
      admitted.text.includes('home-marker'),
      'the scoped CSS of a card visitors may read is served',
    );
  });

  test("a card whose id looks like it has an extension is server-rendered when the realm's policy opens it", async function (assert) {
    let response = await page('/notes/release-2.0', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      /<h1 data-headline[^>]*>[\s\S]*Release notes/.test(response.text),
      "the card's stored HTML is served",
    );
  });

  test('a generic Accept request on a host URL answers a card visitors may not read as it answers a path that holds nothing', async function (assert) {
    let privateCard = await page('/docs/private', GOVERNED_HOST, '*/*');
    let nothing = await page('/docs/missing', GOVERNED_HOST, '*/*');

    assert.strictEqual(privateCard.status, nothing.status, privateCard.text);
    assert.false(
      (privateCard.headers['content-type'] ?? '').startsWith('text/html'),
      'the private card is not served as a page',
    );
    assert.false(privateCard.text.includes('Private doc'));
  });

  test('a dynamic route on a host URL answers a card visitors may not read as not found, as it answers a path that holds nothing', async function (assert) {
    let privateCard = await page('/docs/private', GOVERNED_HOST);
    let nothing = await page('/docs/missing', GOVERNED_HOST);

    assert.strictEqual(nothing.status, 404, nothing.text.slice(0, 300));
    assert.strictEqual(privateCard.status, 404, privateCard.text.slice(0, 300));
    assert.false(privateCard.text.includes('Private doc'));
  });

  test("a path that serves nothing gets the realm's not-found card with status 404, and the app is told the card", async function (assert) {
    let response = await page('/people/nobody', OPEN_HOST);

    assert.strictEqual(response.status, 404, response.text.slice(0, 300));
    assert.true(
      /<h1 data-headline[^>]*>[\s\S]*Nothing lives here/.test(response.text),
      "the page is the not-found card's stored markup",
    );
    assert.strictEqual(response.headers['etag'], undefined);
    assert.false(
      /og:url|rel="canonical"/.test(response.text),
      "a not-found page names no address, not the 404 card's either",
    );
    assert.strictEqual(
      hostConfig(response.text).hostNotFoundCard,
      `http://${OPEN_HOST}/lost`,
      'the app shows the same card for a path it finds nothing at',
    );

    let served = await page('/people/ada-lovelace', OPEN_HOST);
    assert.strictEqual(served.status, 200, served.text.slice(0, 300));
    assert.false(served.text.includes('Nothing lives here'));
    assert.strictEqual(
      hostConfig(served.text).hostNotFoundCard,
      `http://${OPEN_HOST}/lost`,
    );
  });

  test("a page whose card failed to render gets the realm's error card with status 500, and the app is told the card", async function (assert) {
    let response = await page('/broken', OPEN_HOST);

    assert.strictEqual(response.status, 500, response.text.slice(0, 300));
    assert.true(
      response.text.includes('Something broke here'),
      "the error card's stored markup is served",
    );
    assert.strictEqual(response.headers['etag'], undefined);
    assert.false(
      /og:url|rel="canonical"/.test(response.text),
      "an error page names no address, not the error card's either",
    );
    assert.strictEqual(
      hostConfig(response.text).hostErrorCard,
      `http://${OPEN_HOST}/oops`,
    );
  });

  test("a page whose card's template throws gets the realm's error card with status 500", async function (assert) {
    let response = await page('/throws', OPEN_HOST);

    assert.strictEqual(response.status, 500, response.text.slice(0, 300));
    assert.true(
      response.text.includes('Something broke here'),
      "the error card's stored markup is served",
    );
  });

  test('a realm whose rules name no 500 page serves a failed card as before', async function (assert) {
    let response = await page('/broken', PLAIN_HOST);

    assert.notStrictEqual(response.status, 500);
    assert.strictEqual(hostConfig(response.text).hostErrorCard, undefined);
  });

  test('a failed card that visitors may not read does not get the error card', async function (assert) {
    let response = await page('/broken', GOVERNED_HOST);

    assert.notStrictEqual(response.status, 500);
    assert.false(response.text.includes('About us'));
    assert.strictEqual(
      hostConfig(response.text).hostErrorCard,
      `http://${GOVERNED_HOST}/about`,
      'the app is still told the card',
    );
  });

  test("a page at the realm's own URL is not told the error card", async function (assert) {
    let response = await page(
      `${new URL(OPEN).pathname}broken`,
      new URL(OPEN).host,
    );

    assert.notStrictEqual(response.status, 500);
    assert.strictEqual(hostConfig(response.text).hostErrorCard, undefined);
  });

  test("a 404 page's card that visitors may not read is not sent as stored markup", async function (assert) {
    let response = await page('/docs/missing', GOVERNED_HOST);

    assert.strictEqual(response.status, 404, response.text.slice(0, 300));
    assert.false(response.text.includes('Top secret'));
    assert.strictEqual(
      hostConfig(response.text).hostNotFoundCard,
      `http://${GOVERNED_HOST}/secret`,
      'the app is still told the card, and loads it as the visitor',
    );
  });

  test("the realm's own URL serves the bare shell to visitors when the realm has no public read", async function (assert) {
    let response = await request
      .get(new URL(GOVERNED).pathname)
      .set('Accept', 'text/html');

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.false(
      response.text.includes('Governed home'),
      'no stored HTML is served off a host URL',
    );
  });

  test('a routing rule applies on a host URL of a realm without public read', async function (assert) {
    let response = await page('/about', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(
      response.text.includes('About us'),
      "the routed card's stored HTML is served",
    );
    let routingMap = hostConfig(response.text).hostRoutingMap;
    assert.deepEqual(routingMap, [
      { path: '/about', id: `http://${GOVERNED_HOST}/about` },
    ]);
  });

  test("a routed card's own path on a host URL answers 302 to its address, and is served as before off a host URL", async function (assert) {
    let ownPath = await page('/team/ada?ref=newsletter', GOVERNED_HOST);
    assert.strictEqual(ownPath.status, 302, ownPath.text.slice(0, 300));
    assert.true(
      /\b(no-store|no-cache)\b/.test(ownPath.headers['cache-control'] ?? ''),
      'the redirect is checked again before each use',
    );
    assert.strictEqual(
      ownPath.headers.location,
      `http://${GOVERNED_HOST}/people/ada?ref=newsletter`,
      'to the address on the host URL, with the query string',
    );

    let address = await page('/people/ada', GOVERNED_HOST);
    assert.strictEqual(address.status, 200, address.text.slice(0, 300));
    assert.true(address.text.includes('Ada'), 'the address serves the card');

    let unrouted = await page('/notes/release-2.0', GOVERNED_HOST);
    assert.strictEqual(
      unrouted.status,
      200,
      'a card no route fits is served at its own path',
    );

    // A path a card id pattern fits that holds no card matches no route
    // path, so it is served as it was before routes, with no redirect.
    let missing = await page('/team/missing', GOVERNED_HOST);
    assert.strictEqual(missing.status, 200, missing.text.slice(0, 300));
    assert.strictEqual(
      missing.headers.location,
      undefined,
      'a path the pattern fits that holds no card is not redirected',
    );
  });

  test("a field-match card's own path on a host URL answers 302 to its address, and off a host URL serves the card", async function (assert) {
    let ownPath = await page('/staff/ada', OPEN_HOST);
    assert.strictEqual(ownPath.status, 302, ownPath.text.slice(0, 300));
    assert.strictEqual(
      ownPath.headers.location,
      `http://${OPEN_HOST}/people/ada-lovelace`,
    );

    let address = await page('/people/ada-lovelace', OPEN_HOST);
    assert.strictEqual(address.status, 200, address.text.slice(0, 300));
    assert.true(
      address.text.includes('Ada Lovelace'),
      'the address serves the card',
    );

    let offHostURL = await request
      .get(`${new URL(OPEN).pathname}staff/ada`)
      .set('Accept', 'text/html');
    assert.strictEqual(offHostURL.status, 200, offHostURL.text.slice(0, 300));
    assert.true(
      offHostURL.text.includes('Ada Lovelace'),
      "off a host URL the card's own path serves the card",
    );
  });

  test('a page names its address on the canonical host URL as canonical', async function (assert) {
    let response = await page('/landing', OPEN_HOST);

    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(response.text.includes('Open landing'), 'the page is served');
    assert.strictEqual(
      attr(response.text, /<link [^>]*rel="canonical"[^>]*>/, 'href'),
      `http://${OPEN_HOST}/landing`,
      'canonical link',
    );
    assert.strictEqual(
      attr(response.text, /<meta [^>]*property="og:url"[^>]*>/, 'content'),
      `http://${OPEN_HOST}/landing`,
      'og:url',
    );
  });

  test("a page on a host URL that isn't canonical answers a temporary redirect to the same address on the canonical host URL", async function (assert) {
    for (let [path, location] of [
      [`${SPACE_PREFIX}landing?ref=newsletter`, '/landing?ref=newsletter'],
      [SPACE_PREFIX, '/'],
      [SPACE_PREFIX.replace(/\/$/, ''), '/'],
      // A routed address is redirected as it is, and the canonical host URL
      // resolves the route.
      [`${SPACE_PREFIX}people/ada-lovelace`, '/people/ada-lovelace'],
      // So is a path that serves nothing.
      [`${SPACE_PREFIX}missing`, '/missing'],
    ]) {
      let response = await page(path, SPACE_HOST);
      assert.strictEqual(response.status, 302, `${path}: a 302`);
      assert.strictEqual(
        response.headers.location,
        `http://${OPEN_HOST}${location}`,
        `${path}: to the same address on the canonical host URL`,
      );
      assert.strictEqual(
        response.headers['cache-control'],
        'no-store',
        `${path}: the redirect is not kept, since the canonical host URL can change`,
      );
    }

    let head = await request
      .head(`${SPACE_PREFIX}landing`)
      .set('Host', SPACE_HOST)
      .set('Accept', 'text/html');
    assert.strictEqual(head.status, 302, 'a HEAD is redirected too');
    assert.strictEqual(head.headers.location, `http://${OPEN_HOST}/landing`);

    let generic = await page(`${SPACE_PREFIX}landing`, SPACE_HOST, '*/*');
    assert.strictEqual(
      generic.status,
      302,
      'a generic Accept request that gets a page is redirected',
    );
    assert.strictEqual(generic.headers.location, `http://${OPEN_HOST}/landing`);

    // A generic Accept request resolves the route before it is redirected.
    // The redirect is not the route's, so no host-routes line credits it.
    let events: HostRouteTelemetryEvent[] = [];
    setHostRouteTelemetrySink((event) => events.push(event));
    try {
      let routed = await page(
        `${SPACE_PREFIX}people/ada-lovelace`,
        SPACE_HOST,
        '*/*',
      );
      assert.strictEqual(routed.status, 302, 'a routed address is redirected');
      assert.deepEqual(events, [], 'the redirect writes no host-routes line');
      await page('/people/ada-lovelace', OPEN_HOST, '*/*');
      assert.strictEqual(
        events.length,
        1,
        'the route on the canonical host URL writes its line',
      );
    } finally {
      setHostRouteTelemetrySink(undefined);
    }

    let onCanonical = await page('/landing', OPEN_HOST);
    assert.strictEqual(
      onCanonical.status,
      200,
      'the canonical host URL serves the page',
    );
    assert.true(onCanonical.text.includes('Open landing'));

    let onRealmURL = await request
      .get(`${new URL(OPEN).pathname}landing`)
      .set('Accept', 'text/html');
    assert.strictEqual(
      onRealmURL.status,
      200,
      "the realm's own URL serves the page",
    );
    assert.true(onRealmURL.text.includes('Open landing'));
  });

  test("a request for anything other than a page on a host URL that isn't canonical is served there", async function (assert) {
    let cardJSON = await page(
      `${SPACE_PREFIX}landing`,
      SPACE_HOST,
      SupportedMimeType.CardJson,
    );
    assert.strictEqual(cardJSON.status, 200, cardJSON.text.slice(0, 300));
    assert.strictEqual(
      JSON.parse(cardJSON.text).data.id,
      `http://${SPACE_HOST}${SPACE_PREFIX}landing`,
      "the card's JSON names the host URL it came in on",
    );

    let source = await page(
      `${SPACE_PREFIX}landing.json`,
      SPACE_HOST,
      SupportedMimeType.CardSource,
    );
    assert.strictEqual(source.status, 200, source.text.slice(0, 300));
    assert.true(source.text.includes('Open landing'), "the card's source");

    let module = await page(`${SPACE_PREFIX}home`, SPACE_HOST, '*/*');
    assert.strictEqual(module.status, 200, module.text.slice(0, 300));
    assert.false(
      (module.headers['content-type'] ?? '').startsWith('text/html'),
      'a module is served as the module',
    );
  });

  test('a host URL does not serve the default index placeholder', async function (assert) {
    // A host URL serves the copy rendered as a visitor, and the realm's own
    // URL the realm's.
    await db.execute(
      `UPDATE prerendered_html SET isolated_html = $1::text, publicly_readable_prerender_isolated_html = $1::text
       WHERE url = $2 AND type = 'instance'`,
      { bind: [DEFAULT_INDEX_PLACEHOLDER, `${OPEN}index.json`] },
    );
    // A card whose markup only mentions the placeholder's attribute.
    await db.execute(
      `UPDATE prerendered_html SET publicly_readable_prerender_isolated_html = $1
       WHERE url = $2 AND type = 'instance'`,
      {
        bind: [
          '<section data-prerender><article><p>The shell carries data-boxel-realm-index.</p></article></section>',
          `${OPEN}landing.json`,
        ],
      },
    );

    let onHostURL = await page('/', OPEN_HOST);
    assert.strictEqual(onHostURL.status, 200, onHostURL.text.slice(0, 300));
    assert.false(
      onHostURL.text.includes('data-boxel-realm-index'),
      'the placeholder is not served on a host URL',
    );

    let onRealmURL = await request
      .get(new URL(OPEN).pathname)
      .set('Accept', 'text/html');
    assert.true(
      onRealmURL.text.includes('data-boxel-realm-index'),
      "the realm's own URL serves what the index holds",
    );

    let mentioning = await page('/landing', OPEN_HOST);
    assert.true(
      mentioning.text.includes('The shell carries data-boxel-realm-index.'),
      'a card that only mentions the attribute is served',
    );
  });

  test("a page's own og:url is kept, whether its head names it by property or by name", async function (assert) {
    await db.execute(
      `UPDATE prerendered_html SET publicly_readable_prerender_head_html = $1
       WHERE url = $2 AND type = 'instance'`,
      {
        bind: [
          '<title>Landing</title><meta name="og:url" content="https://example.com/landing" />',
          `${OPEN}landing.json`,
        ],
      },
    );

    let response = await page('/landing', OPEN_HOST);
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.strictEqual(
      response.text.match(/og:url/g)?.length,
      1,
      'no second og:url is added',
    );
  });

  test('a generic Accept request on a host URL gets the page for a card, and the module for a module', async function (assert) {
    let cardResponse = await page('/landing', OPEN_HOST, '*/*');
    assert.strictEqual(cardResponse.status, 200, cardResponse.text);
    assert.true(
      (cardResponse.headers['content-type'] ?? '').startsWith('text/html'),
      'a card path is served as a page',
    );
    assert.true(cardResponse.text.includes('Open landing'));

    let moduleResponse = await page('/home', OPEN_HOST, '*/*');
    assert.strictEqual(moduleResponse.status, 200, moduleResponse.text);
    assert.false(
      (moduleResponse.headers['content-type'] ?? '').startsWith('text/html'),
      'a module path is served as the module',
    );
  });

  test('a page on a host URL of a realm everyone may read has an ETag a shared cache may keep, and a matching request gets a 304', async function (assert) {
    let response = await page('/landing', OPEN_HOST);
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    let etag = response.headers['etag'];
    assert.ok(etag, 'the page has an ETag');
    assert.strictEqual(
      response.headers['cache-control'],
      'public, max-age=0, must-revalidate',
    );
    let vary = (response.headers['vary'] ?? '').toLowerCase();
    for (let header of ['accept', 'sec-fetch-dest', 'authorization']) {
      assert.true(vary.includes(header), `it varies on ${header} (${vary})`);
    }

    let conditional = await page('/landing', OPEN_HOST).set(
      'If-None-Match',
      etag,
    );
    assert.strictEqual(
      conditional.status,
      304,
      'a matching request gets a 304',
    );
    assert.notOk(conditional.text, 'with no body');
    assert.strictEqual(conditional.headers['etag'], etag);
  });

  test("a page's ETag changes with its content", async function (assert) {
    let first = await page('/landing', OPEN_HOST);
    let etag = first.headers['etag'];
    assert.ok(etag);

    await db.execute(
      `UPDATE prerendered_html SET publicly_readable_prerender_isolated_html = $1
       WHERE url = $2 AND type = 'instance'`,
      {
        bind: [
          '<section data-prerender><h1 data-headline>Changed landing</h1></section>',
          `${OPEN}landing.json`,
        ],
      },
    );
    let changed = await page('/landing', OPEN_HOST).set('If-None-Match', etag);
    assert.strictEqual(
      changed.status,
      200,
      'the old ETag no longer matches once the page changes',
    );
    assert.true(changed.text.includes('Changed landing'));
    assert.notStrictEqual(changed.headers['etag'], etag);
  });

  test("a page whose markup the realm's policy admits is private", async function (assert) {
    let response = await page('/', GOVERNED_HOST);
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.true(response.text.includes('Governed home'));
    assert.ok(response.headers['etag'], 'it still has an ETag');
    assert.strictEqual(
      response.headers['cache-control'],
      'private, max-age=0, must-revalidate',
      'a grant can answer two visitors differently, so no shared cache keeps it',
    );
  });

  test('a signed-in request for a page is private', async function (assert) {
    let response = await page('/landing', OPEN_HOST).set(
      'Authorization',
      'Bearer not-checked-here',
    );
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.strictEqual(
      response.headers['cache-control'],
      'private, max-age=0, must-revalidate',
    );
  });

  test("a published realm's publish-time ETag never answers a 304 on a host URL", async function (assert) {
    // A published realm names the realm it was published from.
    await db.execute(
      `UPDATE realm_registry
       SET kind = 'published', source_url = $2, last_published_at = '1700000000000'
       WHERE url = $1`,
      { bind: [OPEN, 'http://127.0.0.1:4444/published-from/'] },
    );
    let onRealmURL = await request
      .get(`${new URL(OPEN).pathname}landing`)
      .set('Accept', 'text/html');
    let publishTag = onRealmURL.headers['etag'];
    assert.true(
      (publishTag ?? '').startsWith('"1700000000000-'),
      `the realm's own URL has the publish-time ETag (${publishTag})`,
    );

    let onHostURL = await page('/landing', OPEN_HOST);
    let pageTag = onHostURL.headers['etag'];
    assert.false(
      (pageTag ?? '').startsWith('"1700000000000-'),
      `the host URL has the page-hash ETag (${pageTag})`,
    );
    // The publish-time tag as the host URL's boundary would have sent it, with
    // the suffix that names its translation.
    let suffix = pageTag.match(/(\.h[^"]+)"$/)?.[1];
    assert.ok(suffix, 'the host URL ETag carries the translation suffix');
    let conditional = await page('/landing', OPEN_HOST).set(
      'If-None-Match',
      publishTag.replace(/"$/, `${suffix}"`),
    );
    assert.strictEqual(
      conditional.status,
      200,
      'the publish-time tag does not match the page',
    );
  });

  test('a not-found page on a host URL has no ETag, and no shared cache keeps it', async function (assert) {
    let response = await page('/docs/missing', GOVERNED_HOST);
    assert.strictEqual(response.status, 404, response.text.slice(0, 300));
    assert.strictEqual(response.headers['etag'], undefined);
    assert.strictEqual(
      response.headers['cache-control'],
      'no-store, no-cache, must-revalidate',
    );

    let generic = await page('/missing', OPEN_HOST, '*/*');
    assert.strictEqual(generic.status, 404, generic.text.slice(0, 300));
    assert.true(
      /^(private|no-store)\b/.test(generic.headers['cache-control'] ?? ''),
      `a path the page handler passes on is not kept by a shared cache either (${generic.headers['cache-control']})`,
    );
  });

  test('a page served with no stored markup on a host URL has no ETag, and no shared cache keeps it', async function (assert) {
    let response = await page('/secret', GOVERNED_HOST);
    assert.strictEqual(response.status, 200, response.text.slice(0, 300));
    assert.false(response.text.includes('Top secret'));
    assert.strictEqual(response.headers['etag'], undefined);
    assert.strictEqual(
      response.headers['cache-control'],
      'no-store, no-cache, must-revalidate',
      'another visitor can be answered differently at this path',
    );
  });
});
