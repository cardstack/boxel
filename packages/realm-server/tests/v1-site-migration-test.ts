import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import fsExtra from 'fs-extra';
import jsonwebtoken from 'jsonwebtoken';
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import {
  param,
  PUBLISHED_DIRECTORY_NAME,
  query,
  rri,
  SupportedMimeType,
  systemInitiatedPriority,
  uuidv4,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import { resetV1SiteMigrationRun } from '../handlers/handle-v1-site-migration.ts';
import { anonymousStatus } from '../lib/anonymous-home-page.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  insertUser,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
  waitUntil,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';

const { ensureDirSync, writeFileSync } = fsExtra;

// The v1 site migration (`lib/v1-site-migration.ts`) over one realm server
// holding:
// - Routed: like a production site whose routing rule serves its home page. Only its owner may read it, its
//   policy opens the `Home` card a routing rule serves at `/`, and the source
//   of its modules, to visitors who aren't signed in. Its `index` card is
//   another type, which they can't read. Published at its custom domain and
//   at its owner's Boxel Space on the site domain, as v1 did before the
//   deployment had a Space domain.
// - Open: everyone may read it. Published in its owner's Space, at an
//   Unlisted Link, and at two site names.
// - Closed: only its owner may read it. Published in its owner's Space.
// - A copy of a realm that was deleted.

const ORIGIN = 'http://127.0.0.1:4444';
const ROUTED = `${ORIGIN}/routed-site/`;
const OPEN = `${ORIGIN}/open-site/`;
const CLOSED = `${ORIGIN}/closed-site/`;
const GONE = `${ORIGIN}/gone/`;
const OWNER = '@example.owner:localhost';
const SPACE = 'space.test';
const SITE = 'site.test';
const ROUTED_DOMAIN = 'routed-site.test';

// The v1 published realms, with the time each was last published.
const COPIES = {
  routedDomain: { url: `https://${ROUTED_DOMAIN}/`, source: ROUTED, at: 1000 },
  routedSpace: {
    url: `https://example-owner.${SITE}/routed-site/`,
    source: ROUTED,
    at: 2000,
  },
  openSpace: {
    url: `https://example-owner.${SPACE}/open-site/`,
    source: OPEN,
    at: 1000,
  },
  openUnlisted: {
    url: `https://example-owner.${SPACE}/x7f3k9q2/`,
    source: OPEN,
    at: 1000,
  },
  openOlderName: { url: `https://openfans.${SITE}/`, source: OPEN, at: 500 },
  openNewerName: { url: `https://opennews.${SITE}/`, source: OPEN, at: 3000 },
  closedSpace: {
    url: `https://example-owner.${SPACE}/closed-site/`,
    source: CLOSED,
    at: 1000,
  },
  gone: {
    url: `https://example-owner.${SPACE}/gone/`,
    source: GONE,
    at: 1000,
  },
};

const ANONYMOUS = 'actor() == "anonymous"';

const HOME_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template><h1><@fields.headline /></h1></template>
    };
  }
`;

const OTHER_MODULE = `
  import { CardDef } from "@cardstack/base/card-api";
  export class Other extends CardDef {}
`;

function card(module: string, name: string, attributes = {}) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

function siteFiles(name: string) {
  return {
    'realm.json': realmConfigCardJSON({ name }),
    'home.gts': HOME_MODULE,
    'index.json': card('./home', 'Home', { headline: `${name} home` }),
  };
}

const ROUTED_FILES = {
  'realm.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name: 'Routed' },
        policy: `${ROUTED}policies/site`,
        hostRoutingRules: [{ path: '/' }],
      },
      relationships: {
        'hostRoutingRules.0.instance': { links: { self: './Home/home' } },
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/base/realm-config'),
          name: 'RealmConfig',
        },
      },
    },
  }),
  'home.gts': HOME_MODULE,
  'other.gts': OTHER_MODULE,
  'Home/home.json': card('../home', 'Home', { headline: 'Routed' }),
  'index.json': card('./other', 'Other'),
  'policies/site.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        rules: [
          {
            targetType: { module: `${ROUTED}home`, name: 'Home' },
            grants: [{ operation: 'read', where: ANONYMOUS }],
          },
          {
            targetType: {
              module: rri('@cardstack/base/ts-file-def'),
              name: 'TsFileDef',
            },
            grants: [{ operation: 'readSource', where: ANONYMOUS }],
          },
        ],
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/catalog/realm-policy/realm-policy'),
          name: 'RealmPolicy',
        },
      },
    },
  }),
};

module(basename(import.meta.filename), function (hooks) {
  let realms: Realm[] = [];
  let server: Server;
  let request: SuperTest<Test>;
  let db: PgAdapter;
  let realmsRootPath: string;
  let previousOverrides: string | undefined;

  // The server reads the custom domains it allows when it starts, so this
  // runs before the template is built.
  hooks.before(function () {
    previousOverrides = process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES;
    process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES = JSON.stringify({
      [ROUTED]: ROUTED_DOMAIN,
    });
  });
  hooks.after(function () {
    if (previousOverrides === undefined) {
      delete process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES;
    } else {
      process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES = previousOverrides;
    }
  });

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
    let ownerOnly = { [OWNER]: ['read', 'write', 'realm-owner'] as const };
    realmsRootPath = join(dirSync().name, 'realm_server_1');
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath,
      realms: [
        {
          realmURL: new URL(ROUTED),
          fileSystem: ROUTED_FILES,
          permissions: { ...ownerOnly } as any,
        },
        {
          realmURL: new URL(OPEN),
          fileSystem: siteFiles('Open'),
          permissions: { '*': ['read'], ...ownerOnly } as any,
        },
        {
          realmURL: new URL(CLOSED),
          fileSystem: siteFiles('Closed'),
          permissions: { ...ownerOnly } as any,
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      domainsForPublishedRealms: { boxelSpace: SPACE, boxelSite: SITE },
    });
    server = result.testRealmHttpServer;
    realms = result.realms;
    request = supertest(server);
  }

  async function stop() {
    for (let each of realms) {
      each.__testOnlyClearCaches();
      each.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
    resetV1SiteMigrationRun();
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
      await seedV1Sites();
    },
    afterEach: stop,
  });

  // Registry rows for the source realms, and the v1 copies as v1 publishing
  // left them: a registry row, a directory and permissions each, and the site
  // names the owner claimed for Open.
  async function seedV1Sites() {
    for (let [url, diskId] of [
      [ROUTED, 'example.owner/routed-site'],
      [OPEN, 'example.owner/open-site'],
      [CLOSED, 'example.owner/closed-site'],
    ]) {
      await query(db, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
        param(url),
        `, 'source',`,
        param(diskId),
        `, 'example.owner') ON CONFLICT (url) DO NOTHING`,
      ]);
    }
    for (let copy of Object.values(COPIES)) {
      let diskId = uuidv4();
      let dir = join(realmsRootPath, PUBLISHED_DIRECTORY_NAME, diskId);
      ensureDirSync(dir);
      writeFileSync(
        join(dir, 'realm.json'),
        realmConfigCardJSON({ name: 'Copy' }),
      );
      await query(db, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url, last_published_at) VALUES (`,
        param(copy.url),
        `, 'published',`,
        param(diskId),
        `,`,
        param(`realm/${PUBLISHED_DIRECTORY_NAME}_${diskId}`),
        `,`,
        param(copy.source),
        `,`,
        param(copy.at),
        `)`,
      ]);
      // As v1 publishing grants them: its own account and its publisher own
      // it, and everyone may read it.
      for (let [username, owner] of [
        [`@realm/${PUBLISHED_DIRECTORY_NAME}_${diskId}:localhost`, true],
        [OWNER, true],
        ['*', false],
      ] as const) {
        await query(db, [
          `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
          param(copy.url),
          `,`,
          param(username),
          `, true, false,`,
          param(owner),
          `)`,
        ]);
      }
    }
    let [existing] = (await query(db, [
      `SELECT id FROM users WHERE matrix_user_id =`,
      param(OWNER),
    ])) as { id: string }[];
    let user =
      existing ??
      (await insertUser(db, OWNER, 'cus_example_owner', 'owner@example.com'));
    for (let hostname of [`openfans.${SITE}`, `opennews.${SITE}`]) {
      await query(db, [
        `INSERT INTO claimed_domains_for_sites (user_id, hostname, source_realm_url, claimed_at) VALUES (`,
        param(user.id),
        `,`,
        param(hostname),
        `,`,
        param(OPEN),
        `,`,
        param(Math.floor(Date.now() / 1000)),
        `)`,
      ]);
    }
  }

  function operatorToken() {
    return jsonwebtoken.sign(
      { operator: 'v1-site-migration' },
      realmSecretSeed,
      { audience: ORIGIN, expiresIn: '5m' },
    );
  }

  function migrate(params = '') {
    return request
      .post(`/_v1-site-migration${params}`)
      .set('Authorization', `Bearer ${operatorToken()}`);
  }

  async function runMigration() {
    let started = await migrate('?run=true&staggerSeconds=0');
    if (started.status !== 202) {
      throw new Error(
        `the run did not start: ${started.status} ${started.text}`,
      );
    }
    let state: any;
    await waitUntil(
      async () => {
        state = (
          await request
            .get('/_v1-site-migration')
            .set('Authorization', `Bearer ${operatorToken()}`)
        ).body;
        return !state.running;
      },
      { timeout: 60_000, interval: 250 },
    );
    if (state.error) {
      throw new Error(`the run failed: ${state.error}`);
    }
    return state.report;
  }

  function sites(report: any) {
    let byURL: Record<string, any> = {};
    for (let source of report.sources) {
      for (let each of source.sites) {
        byURL[each.publishedRealmURL] = each;
      }
    }
    return byURL;
  }

  function decision(each: any) {
    return {
      action: each.action,
      reason: each.reason,
      ...(each.hostURL ? { hostURL: each.hostURL } : {}),
    };
  }

  // What each site becomes. The run reports the same, so both tests hold
  // their reports to it.
  const EXPECTED: Record<string, object> = {
    [COPIES.routedDomain.url]: {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://${ROUTED_DOMAIN}/`,
        kind: 'custom-domain',
        isCanonical: true,
      },
    },
    [COPIES.routedSpace.url]: {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://example-owner.${SITE}/routed-site/`,
        kind: 'boxel-space',
        isCanonical: false,
      },
    },
    [COPIES.openSpace.url]: {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://example-owner.${SPACE}/open-site/`,
        kind: 'boxel-space',
        isCanonical: false,
      },
    },
    [COPIES.openUnlisted.url]: { action: 'freeze', reason: 'unlisted-link' },
    // Two site names: the more recently published one is canonical.
    [COPIES.openNewerName.url]: {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://opennews.${SITE}/`,
        kind: 'site-name',
        isCanonical: true,
      },
    },
    [COPIES.openOlderName.url]: {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://openfans.${SITE}/`,
        kind: 'site-name',
        isCanonical: false,
      },
    },
    [COPIES.closedSpace.url]: {
      action: 'freeze',
      reason: 'home-page-unreadable',
    },
    [COPIES.gone.url]: { action: 'freeze', reason: 'source-realm-deleted' },
  };

  test('a dry run reports what each site becomes and changes nothing', async function (assert) {
    let routed = realms.find((each) => each.url === ROUTED)!;
    assert.strictEqual(
      await anonymousStatus(
        routed,
        `${ROUTED}index`,
        SupportedMimeType.CardJson,
      ),
      401,
      'a visitor who is not signed in can’t read Routed’s index card',
    );

    let response = await migrate('?sunsetDate=2027-06-30');
    assert.strictEqual(response.status, 200, 'HTTP 200');
    let report = response.body;
    assert.true(report.dryRun);
    let byURL = sites(report);
    for (let [url, expected] of Object.entries(EXPECTED)) {
      assert.deepEqual(decision(byURL[url]), expected, url);
    }
    assert.deepEqual(report.totals, { move: 5, freeze: 3, hold: 0 });
    let routedSource = report.sources.find(
      (each: any) => each.sourceRealmURL === ROUTED,
    );
    assert.strictEqual(
      routedSource.canonicalHostURL,
      `http://${ROUTED_DOMAIN}/`,
    );

    let [notice] = report.owners;
    assert.strictEqual(notice.owner, OWNER, 'one notice, to the owner');
    assert.strictEqual(notice.moving.length, 5);
    assert.strictEqual(notice.frozen.length, 3);
    assert.true(
      notice.message.includes('2027-06-30'),
      'the notice gives the sunset date',
    );

    let hostURLs = await query(db, [`SELECT 1 FROM realm_host_urls`]);
    assert.strictEqual(hostURLs.length, 0, 'no host URL was written');
    let copies = await query(db, [
      `SELECT url FROM realm_registry WHERE kind = 'published'`,
    ]);
    assert.strictEqual(copies.length, 8, 'every copy is still there');
    let renders = await query(db, [
      `SELECT 1 FROM jobs WHERE job_type = 'from-scratch-index' AND args->>'freshPass' = 'true'`,
    ]);
    assert.strictEqual(renders.length, 0, 'no realm was rendered again');
  });

  test('a run moves the sites that can move, deletes their copies and leaves the rest frozen', async function (assert) {
    let report = await runMigration();
    let byURL = sites(report);
    for (let [url, expected] of Object.entries(EXPECTED)) {
      assert.deepEqual(decision(byURL[url]), expected, url);
      if ((expected as any).action === 'move') {
        assert.true(byURL[url].copyDeleted, `${url}: its copy was deleted`);
      }
    }

    let hostURLs = (await query(db, [
      `SELECT r.url AS realm, h.kind, h.host || h.path_prefix AS address, h.is_canonical`,
      `FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id`,
      `ORDER BY address`,
    ])) as {
      realm: string;
      kind: string;
      address: string;
      is_canonical: boolean;
    }[];
    assert.deepEqual(hostURLs, [
      {
        realm: ROUTED,
        kind: 'boxel-space',
        address: `example-owner.${SITE}/routed-site/`,
        is_canonical: false,
      },
      {
        realm: OPEN,
        kind: 'boxel-space',
        address: `example-owner.${SPACE}/open-site/`,
        is_canonical: false,
      },
      {
        realm: OPEN,
        kind: 'site-name',
        address: `openfans.${SITE}/`,
        is_canonical: false,
      },
      {
        realm: OPEN,
        kind: 'site-name',
        address: `opennews.${SITE}/`,
        is_canonical: true,
      },
      {
        realm: ROUTED,
        kind: 'custom-domain',
        address: `${ROUTED_DOMAIN}/`,
        is_canonical: true,
      },
    ]);

    let copies = (await query(db, [
      `SELECT url FROM realm_registry WHERE kind = 'published' ORDER BY url`,
    ])) as { url: string }[];
    assert.deepEqual(
      copies.map(({ url }) => url),
      [COPIES.closedSpace.url, COPIES.gone.url, COPIES.openUnlisted.url],
      'only the frozen sites keep their copies',
    );
    let movedPermissions = await query(db, [
      `SELECT 1 FROM realm_user_permissions WHERE realm_url =`,
      param(COPIES.routedDomain.url),
    ]);
    assert.strictEqual(
      movedPermissions.length,
      0,
      'a moved copy’s permissions go',
    );

    let renders = (await query(db, [
      `SELECT args->>'realmURL' AS realm, priority FROM jobs`,
      `WHERE job_type = 'from-scratch-index' AND args->>'freshPass' = 'true'`,
      `ORDER BY id`,
    ])) as { realm: string; priority: number }[];
    assert.deepEqual(
      renders,
      [
        { realm: OPEN, priority: systemInitiatedPriority },
        { realm: ROUTED, priority: systemInitiatedPriority },
      ],
      'each realm with a moved site renders again, below user work',
    );

    let served = await request
      .get('/Home/home')
      .set('Host', ROUTED_DOMAIN)
      .set('Accept', SupportedMimeType.CardJson);
    assert.strictEqual(
      served.status,
      200,
      'routed-site.test serves the live realm’s home card to a visitor',
    );

    let again = await runMigration();
    assert.deepEqual(
      again.totals,
      { move: 0, freeze: 3, hold: 0 },
      'a second run finds only the frozen sites',
    );
  });

  test('a frozen site whose home page became readable moves on the next run', async function (assert) {
    await query(db, [
      `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
      param(CLOSED),
      `, '*', true, false, false)`,
    ]);
    let report = await runMigration();
    assert.deepEqual(decision(sites(report)[COPIES.closedSpace.url]), {
      action: 'move',
      reason: 'readable-home-page',
      hostURL: {
        url: `http://example-owner.${SPACE}/closed-site/`,
        kind: 'boxel-space',
        isCanonical: true,
      },
    });
  });

  test('only an operator token for the migration reaches it', async function (assert) {
    let refused = await request
      .post('/_v1-site-migration')
      .set(
        'Authorization',
        `Bearer ${jsonwebtoken.sign({ operator: 'data-keys' }, realmSecretSeed, { audience: ORIGIN, expiresIn: '5m' })}`,
      );
    assert.strictEqual(refused.status, 401);
  });
});
