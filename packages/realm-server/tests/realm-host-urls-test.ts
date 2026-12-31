import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import type { SuperTest, Test } from 'supertest';
import type {
  DBAdapter,
  ExecuteOptions,
  Realm,
} from '@cardstack/runtime-common';
import { param, query, SupportedMimeType } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type { RealmHttpServer as Server, RealmServer } from '../server.ts';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import { insertPermissions } from '@cardstack/runtime-common/db-queries/realm-permission-queries';
import {
  closeServer,
  realmConfigCardJSON,
  setupDB,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import {
  HostURLResolver,
  hostKey,
  notifyHostURLsChanged,
  toRealmURL,
} from '../lib/realm-host-urls.ts';
import {
  HostURLDomains,
  hostURLDomainFilter,
  type HostURLDomainsConfig,
} from '../lib/realm-host-urls-domains.ts';

module(basename(import.meta.filename), function () {
  module('toRealmURL', function () {
    let match = {
      hostURL: 'https://site.example.test/shop/',
      realmURL: 'https://realms.example.test/owner/store/',
      isCanonical: true,
    };

    test('keeps the path below the host URL, and the query', function (assert) {
      assert.strictEqual(
        toRealmURL(
          new URL('https://site.example.test/shop/products/1?x=y'),
          match,
        ).href,
        'https://realms.example.test/owner/store/products/1?x=y',
      );
    });

    test('maps the host URL without its trailing slash to the realm URL without one', function (assert) {
      assert.strictEqual(
        toRealmURL(new URL('https://site.example.test/shop'), match).href,
        'https://realms.example.test/owner/store',
      );
    });
  });

  module('hostURLDomainFilter', function () {
    function filter(config: HostURLDomainsConfig) {
      return hostURLDomainFilter(new HostURLDomains(config))!;
    }

    test('admits subdomains of the Space and site domains, and listed custom domains', function (assert) {
      let mayHave = filter({
        boxelSpace: 'boxel.space',
        boxelSite: 'boxel.site',
        customDomains: { 'https://realms.example.test/a/b/': 'Example.TEST' },
      });
      assert.true(mayHave('someone.boxel.space'));
      assert.true(mayHave('a-site.boxel.site'));
      assert.true(mayHave('example.test'));
      assert.false(mayHave('boxel.space'), 'not the domain itself');
      assert.false(mayHave('notboxel.space'), 'not a lookalike');
      assert.false(mayHave('a.b.boxel.space'), 'not a deeper subdomain');
      assert.false(mayHave('www.example.test'), 'a custom domain is exact');
      assert.false(mayHave('app.boxel.ai'));
    });

    test('admits a custom domain configured as a URL by its host', function (assert) {
      let mayHave = filter({
        customDomains: {
          'https://realms.example.test/a/b/': 'https://Choreo.Example.TEST/',
          'https://realms.example.test/a/c/': 'not a domain://',
        },
      });
      assert.true(mayHave('choreo.example.test'));
      assert.false(mayHave('https://choreo.example.test/'));
    });

    test('keeps a port as part of the domain', function (assert) {
      let mayHave = filter({ boxelSpace: 'localhost:4201' });
      assert.true(mayHave('someone.localhost:4201'));
      assert.false(mayHave('someone.localhost:4202'));
    });

    test('admits a domain configured without a port on any port, as publishing does', function (assert) {
      let mayHave = filter({
        boxelSpace: 'localhost',
        customDomains: {
          'https://realms.example.test/a/b/': 'choreo.example.test',
          'https://realms.example.test/a/c/': 'pinned.example.test:4201',
        },
      });
      assert.true(mayHave('someone.localhost'));
      assert.true(mayHave('someone.localhost:4201'));
      assert.true(mayHave('choreo.example.test'));
      assert.true(mayHave('choreo.example.test:4201'));
      assert.true(mayHave('pinned.example.test:4201'));
      assert.false(
        mayHave('pinned.example.test:4202'),
        'a domain configured with a port admits only that port',
      );
      assert.false(mayHave('pinned.example.test'));
    });

    test('parses the Space and site domains as it parses custom domains', function (assert) {
      for (let boxelSpace of [
        'Boxel.Space',
        'boxel.space:443',
        'https://boxel.space/',
        'boxel.space.',
      ]) {
        let mayHave = filter({ boxelSpace });
        assert.true(mayHave('someone.boxel.space'), boxelSpace);
      }
    });

    test('is undefined when no domain is configured', function (assert) {
      assert.strictEqual(
        hostURLDomainFilter(new HostURLDomains({})),
        undefined,
      );
    });

    test('reads the custom domains of the deployment overrides', function (assert) {
      let mayHave = hostURLDomainFilter(
        HostURLDomains.fromDeployment(
          { boxelSpace: 'boxel.space' },
          JSON.stringify({
            'https://realms.example.test/a/b/': 'choreo.example.test',
          }),
        ),
      )!;
      assert.true(mayHave('choreo.example.test'));
      assert.true(mayHave('someone.boxel.space'));
    });
  });

  module('HostURLDomains.check', function () {
    let realmURL = 'https://realms.example.test/owner/store/';
    let domains = new HostURLDomains({
      boxelSpace: 'boxel.space',
      boxelSite: 'boxel.site',
      customDomains: { [realmURL]: 'shop.example.test' },
    });

    function check(hostURL: string, forRealm = realmURL) {
      return domains.check(new URL(hostURL), forRealm);
    }

    test('accepts a Boxel Space host URL one path segment under a subdomain', function (assert) {
      assert.deepEqual(check('https://Owner.Boxel.Space/store'), {
        accepted: {
          kind: 'boxel-space',
          host: 'owner.boxel.space',
          pathPrefix: '/store/',
          subdomain: 'owner',
        },
      });
    });

    test('accepts a site name at the root of its subdomain', function (assert) {
      assert.deepEqual(check('https://my-site.boxel.site/'), {
        accepted: {
          kind: 'site-name',
          host: 'my-site.boxel.site',
          pathPrefix: '/',
          subdomain: 'my-site',
        },
      });
    });

    test('accepts a custom domain only for the realm it is allowed for', function (assert) {
      assert.deepEqual(check('https://shop.example.test/'), {
        accepted: {
          kind: 'custom-domain',
          host: 'shop.example.test',
          pathPrefix: '/',
        },
      });
      assert.deepEqual(
        check(
          'https://shop.example.test',
          'https://realms.example.test/owner/store',
        ),
        {
          accepted: {
            kind: 'custom-domain',
            host: 'shop.example.test',
            pathPrefix: '/',
          },
        },
        'the realm URL is compared with a trailing slash',
      );
      let other = check(
        'https://shop.example.test/',
        'https://realms.example.test/owner/other/',
      );
      assert.true('refused' in other);
    });

    test('refuses a host on no allowed domain, naming the domains', function (assert) {
      let result = check('https://owner.example.org/store/');
      assert.true('refused' in result);
      if ('refused' in result) {
        assert.true(result.refused.includes('boxel.space'));
        assert.true(result.refused.includes('boxel.site'));
      }
      assert.true('refused' in check('https://boxel.space/store/'));
      assert.true('refused' in check('https://a.b.boxel.site/'));
    });

    test('refuses a site with a path, a Space host URL at a root or deeper, and a custom domain with a path', function (assert) {
      assert.true('refused' in check('https://my-site.boxel.site/page/'));
      assert.true('refused' in check('https://owner.boxel.space/'));
      assert.true('refused' in check('https://owner.boxel.space/a/b/'));
      assert.true('refused' in check('https://shop.example.test/page/'));
    });

    test('refuses a URL with a query, a fragment, credentials or another protocol', function (assert) {
      assert.true('refused' in check('https://my-site.boxel.site/?x=1'));
      assert.true('refused' in check('https://my-site.boxel.site/#x'));
      assert.true('refused' in check('https://u:p@my-site.boxel.site/'));
      assert.true('refused' in check('ftp://my-site.boxel.site/'));
    });

    test('tells a Space from a site by the path when both are on one domain', function (assert) {
      let local = new HostURLDomains({
        boxelSpace: 'localhost:4201',
        boxelSite: 'localhost:4201',
      });
      let space = local.check(
        new URL('http://owner.localhost:4201/store/'),
        realmURL,
      );
      let site = local.check(new URL('http://owner.localhost:4201/'), realmURL);
      assert.strictEqual(
        'accepted' in space ? space.accepted.kind : undefined,
        'boxel-space',
      );
      assert.strictEqual(
        'accepted' in site ? site.accepted.kind : undefined,
        'site-name',
      );
      assert.true(
        'refused' in
          local.check(new URL('http://owner.localhost:4202/'), realmURL),
      );
    });

    test('a host the check accepts is one the resolver looks up', function (assert) {
      let mayHave = hostURLDomainFilter(domains)!;
      for (let url of [
        'https://owner.boxel.space/store/',
        'https://my-site.boxel.site/',
        'https://shop.example.test/',
      ]) {
        let result = check(url);
        let host = 'accepted' in result ? result.accepted.host : '';
        assert.true(mayHave(host), url);
      }
    });
  });

  module('hostKey', function () {
    test('drops a trailing dot, a default port and case', function (assert) {
      assert.strictEqual(
        hostKey(new URL('https://Someone.Boxel.Space./page')),
        'someone.boxel.space',
      );
      assert.strictEqual(
        hostKey(new URL('https://someone.boxel.space.:443/')),
        'someone.boxel.space',
      );
      assert.strictEqual(
        hostKey(new URL('http://someone.localhost.:4201/')),
        'someone.localhost:4201',
      );
    });
  });

  module('HostURLResolver', function () {
    // An adapter that records the host each query asks for, and answers with
    // one host URL at the root of that host. `hold` makes the next host query
    // wait until the returned function is called. The read of the URLs stored
    // HTML was rendered against finds none.
    function fakeAdapter() {
      let queriedHosts: string[] = [];
      let held: Promise<void> | undefined;
      let adapter = {
        kind: 'pg',
        async execute(sql: string, opts?: { bind?: unknown[] }) {
          if (sql.includes('rendered_against_url')) {
            return [];
          }
          let host = String(opts?.bind?.[0]);
          queriedHosts.push(host);
          if (held) {
            let waitFor = held;
            held = undefined;
            await waitFor;
          }
          return [
            {
              path_prefix: '/',
              is_canonical: true,
              url: `https://realms.example.test/${host}/`,
            },
          ];
        },
      } as unknown as DBAdapter;
      return {
        adapter,
        queriedHosts,
        hold(): () => void {
          let release!: () => void;
          held = new Promise<void>((resolve) => (release = resolve));
          return release;
        },
      };
    }

    function url(host: string) {
      return new URL(`https://${host}/page`);
    }

    test('caches a host until its entry expires', async function (assert) {
      let now = 0;
      let { adapter, queriedHosts } = fakeAdapter();
      let resolver = new HostURLResolver(adapter, {
        ttlMs: 1000,
        now: () => now,
      });

      await resolver.resolve(url('a.example.test'));
      await resolver.resolve(url('a.example.test'));
      assert.deepEqual(
        queriedHosts,
        ['a.example.test'],
        'the second resolve is cached',
      );

      now = 1001;
      await resolver.resolve(url('a.example.test'));
      assert.deepEqual(
        queriedHosts,
        ['a.example.test', 'a.example.test'],
        'an expired entry is read again',
      );
    });

    test('a cached entry expires ttlMs after its query started, however long the query took', async function (assert) {
      let now = 0;
      let { adapter, queriedHosts, hold } = fakeAdapter();
      let resolver = new HostURLResolver(adapter, {
        ttlMs: 1000,
        now: () => now,
      });

      let release = hold();
      let inFlight = resolver.resolve(url('a.example.test'));
      now = 900;
      release();
      await inFlight;

      now = 1001;
      await resolver.resolve(url('a.example.test'));
      assert.deepEqual(
        queriedHosts,
        ['a.example.test', 'a.example.test'],
        'the slow read is not trusted past ttlMs from its start',
      );
    });

    test('a host forgotten while its query runs is not cached', async function (assert) {
      let { adapter, queriedHosts, hold } = fakeAdapter();
      let resolver = new HostURLResolver(adapter);

      let release = hold();
      let inFlight = resolver.resolve(url('a.example.test'));
      resolver.forget('a.example.test');
      release();
      await inFlight;

      await resolver.resolve(url('a.example.test'));
      assert.deepEqual(
        queriedHosts,
        ['a.example.test', 'a.example.test'],
        'the result read before the change is not kept',
      );
    });

    test('a host the filter excludes costs no query', async function (assert) {
      let { adapter, queriedHosts } = fakeAdapter();
      let resolver = new HostURLResolver(adapter, {
        mayHaveHostURLs: (host) => host.endsWith('.allowed.test'),
      });

      assert.strictEqual(
        await resolver.resolve(url('any.other.test')),
        undefined,
      );
      assert.ok(await resolver.resolve(url('a.allowed.test')));
      assert.deepEqual(queriedHosts, ['a.allowed.test']);
    });

    test('holds at most maxHosts hosts, dropping the least recently used', async function (assert) {
      let { adapter, queriedHosts } = fakeAdapter();
      let resolver = new HostURLResolver(adapter, { maxHosts: 2 });

      await resolver.resolve(url('a.example.test'));
      await resolver.resolve(url('b.example.test'));
      await resolver.resolve(url('a.example.test')); // a is now the most recent
      await resolver.resolve(url('c.example.test')); // drops b
      queriedHosts.length = 0;

      await resolver.resolve(url('a.example.test'));
      await resolver.resolve(url('c.example.test'));
      await resolver.resolve(url('b.example.test'));
      assert.deepEqual(
        queriedHosts,
        ['b.example.test'],
        'only the dropped host is read again',
      );
    });
  });

  module('HostURLResolver.renderedAgainstURLs', function (hooks) {
    const INDEX = 'prerendered_html_rendered_against_url_index';
    const realmA = 'https://realms.example.test/a/';
    const realmB = 'https://realms.example.test/b/';
    let dbAdapter: PgAdapter;

    setupDB(hooks, {
      beforeEach: async (adapter) => {
        dbAdapter = adapter;
      },
    });

    async function insertRows(
      realmURL: string,
      count: number,
      renderedAgainstURL: string | null,
      isDeleted = false,
    ) {
      await dbAdapter.execute(
        `INSERT INTO prerendered_html
           (url, file_alias, realm_url, type, generation, deps, rendered_against_url, is_deleted)
         SELECT $1 || md5(random()::text) || '.json', $1 || g, $1, 'instance', 1, '[]', $2, $3
         FROM generate_series(1, $4) g`,
        { bind: [realmURL, renderedAgainstURL, isDeleted, count] },
      );
    }

    // Most rows were rendered against their realm's own URL, as every render
    // records today. With statistics gathered over them, a plain SELECT
    // DISTINCT with the index's predicate plans as a full read of the table.
    test('reads the distinct URLs from the partial index, not the table', async function (assert) {
      await insertRows(realmA, 2000, realmA);
      await insertRows(realmA, 30, 'https://one.example.test/');
      await insertRows(realmA, 20, 'https://another.example.test/');
      await insertRows(realmB, 10, 'https://b.example.test/');
      await insertRows(realmB, 5, null);
      await insertRows(realmB, 3, 'https://deleted.example.test/', true);
      await dbAdapter.execute('ANALYZE prerendered_html');

      let plans: string[] = [];
      let explaining = new Proxy(dbAdapter, {
        get(target, property) {
          if (property === 'execute') {
            return async (sql: string, opts?: ExecuteOptions) => {
              if (sql.includes('prerendered_html')) {
                plans.push(
                  JSON.stringify(
                    await target.execute(`EXPLAIN (FORMAT JSON) ${sql}`, opts),
                  ),
                );
              }
              return await target.execute(sql, opts);
            };
          }
          let value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      let urls = await new HostURLResolver(explaining).renderedAgainstURLs();

      assert.deepEqual(
        Object.fromEntries(urls),
        {
          [realmA]: [
            'https://another.example.test/',
            'https://one.example.test/',
          ],
          [realmB]: ['https://b.example.test/'],
        },
        "each realm's live URLs other than its own, once each",
      );
      assert.strictEqual(plans.length, 1, 'the read is one query');
      assert.true(
        plans[0].includes(INDEX),
        `the read should use ${INDEX}; got: ${plans[0]}`,
      );
      assert.false(
        plans[0].includes('"Seq Scan"'),
        `the read should not scan the table; got: ${plans[0]}`,
      );
    });
  });

  module('requests on a host URL', function (hooks) {
    let testRealm: Realm;
    let testRealmServer: RealmServer;
    let testRealmHttpServer: Server;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    const PUB_REALM_URL = 'http://pub.localhost/';
    const PRIVATE_REALM_URL = 'http://private.localhost/';

    hooks.afterEach(async function () {
      for (let url of [PUB_REALM_URL, PRIVATE_REALM_URL]) {
        testRealmServer?.testingOnlyReconciler.mounted.get(url)?.unsubscribe();
      }
      await closeServer(testRealmHttpServer);
    });

    setupPermissionedRealmCached(hooks, {
      permissions: { '*': ['read'] },
      fileSystem: { 'hello.txt': 'hello from the realm' },
      onRealmSetup(args) {
        testRealm = args.testRealm;
        testRealmServer = args.testRealmServer.testRealmServer;
        testRealmHttpServer = args.testRealmHttpServer;
        request = args.request;
        dbAdapter = args.dbAdapter;
      },
    });

    // A registry row for a realm URL, so a host URL can name it. Returns the
    // row's id.
    async function register(url: string): Promise<string> {
      let rows = (await query(dbAdapter, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
        param(url),
        `, 'source', `,
        param(`test/${url}`),
        `, 'test-owner') ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url RETURNING id`,
      ])) as { id: string }[];
      return rows[0].id;
    }

    async function addHostURL(
      realmId: string,
      host: string,
      pathPrefix = '/',
      isCanonical = false,
    ): Promise<void> {
      await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realmId),
        `, 'site-name', `,
        param(host),
        `, `,
        param(pathPrefix),
        `, `,
        param(isCanonical),
        `, '@test-owner:localhost')`,
      ]);
    }

    // A realm of its own, served at a registry URL on the host of `url`.
    async function mountRegistryRealm(
      url: string,
      diskId: string,
      permissions: Record<string, ('read' | 'write')[]>,
    ): Promise<void> {
      let dir = join(testRealmServer.testingOnlyRealmsRootPath, diskId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'realm.json'),
        realmConfigCardJSON({ name: 'Registry realm' }),
      );
      writeFileSync(join(dir, 'hello.txt'), 'hello from the registry realm');
      await insertSourceRealmInRegistry(dbAdapter, {
        url,
        diskId,
        ownerUsername: 'test-owner',
      });
      await insertPermissions(dbAdapter, new URL(url), permissions);
      await testRealmServer.testingOnlyReconcile();
    }

    function getSource(host: string, path: string) {
      return request
        .get(path)
        .set('Host', host)
        .set('Accept', SupportedMimeType.CardSource);
    }

    function getPage(host: string, path: string) {
      return request.get(path).set('Host', host).set('Accept', 'text/html');
    }

    // A change is announced to the server's cache asynchronously, so wait for
    // the status the change should produce.
    async function statusOnceSettled(
      host: string,
      path: string,
      expected: number,
    ): Promise<number> {
      let status = (await getSource(host, path)).status;
      for (let attempt = 0; attempt < 50 && status !== expected; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        status = (await getSource(host, path)).status;
      }
      return status;
    }

    test('a host URL at the root of its host reaches its realm', async function (assert) {
      await addHostURL(await register(testRealm.url), 'site.localhost');

      let response = await getSource('site.localhost', '/hello.txt');

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(response.text, 'hello from the realm');
    });

    test('a host URL with a path prefix reaches its realm only under the prefix', async function (assert) {
      await addHostURL(
        await register(testRealm.url),
        'space.localhost',
        '/shop/',
      );

      let underPrefix = await getSource('space.localhost', '/shop/hello.txt');
      assert.strictEqual(underPrefix.status, 200, 'served under the prefix');
      assert.strictEqual(underPrefix.text, 'hello from the realm');

      let outsidePrefix = await getSource(
        'space.localhost',
        '/other/hello.txt',
      );
      assert.strictEqual(outsidePrefix.status, 404, 'not served elsewhere');
    });

    test('the host URL with the longest path prefix wins', async function (assert) {
      let elsewhere = await register(`${testRealm.url}elsewhere/`);
      await addHostURL(elsewhere, 'nested.localhost', '/');
      await addHostURL(
        await register(testRealm.url),
        'nested.localhost',
        '/shop/',
      );

      let response = await getSource('nested.localhost', '/shop/hello.txt');
      assert.strictEqual(response.status, 200, 'the longer prefix is served');
      assert.strictEqual(response.text, 'hello from the realm');

      let shorter = await getSource('nested.localhost', '/hello.txt');
      assert.strictEqual(
        shorter.status,
        404,
        'the shorter prefix maps to the other realm, which has no such file',
      );
    });

    // During migration a v1 published URL is both a published copy's registry
    // URL and its source realm's host URL. The host URL must win.
    test('a host URL is resolved before a registry URL on the same host', async function (assert) {
      // A realm of its own at the registry URL, so the request is served
      // there before the host URL exists.
      await mountRegistryRealm(PUB_REALM_URL, 'pub-localhost', {
        '*': ['read'],
      });

      let before = await getSource('pub.localhost', '/hello.txt');
      assert.strictEqual(before.status, 200, 'the registry URL is served');
      assert.strictEqual(before.text, 'hello from the registry realm');

      await addHostURL(await register(testRealm.url), 'pub.localhost');
      await notifyHostURLsChanged(dbAdapter, 'pub.localhost');

      let after = await getSource('pub.localhost', '/hello.txt');
      for (
        let attempt = 0;
        attempt < 50 && after.text !== 'hello from the realm';
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        after = await getSource('pub.localhost', '/hello.txt');
      }
      assert.strictEqual(after.status, 200);
      assert.strictEqual(
        after.text,
        'hello from the realm',
        'the host URL now routes the request to the test realm',
      );
    });

    test('a host outside the configured domains is never looked up', async function (assert) {
      await addHostURL(await register(testRealm.url), 'site.example.test');

      let response = await getSource('site.example.test', '/hello.txt');
      assert.notStrictEqual(
        response.text,
        'hello from the realm',
        'the test server configures only localhost, so the host URL is ignored',
      );
    });

    test('a removed host URL answers 404 once its change is announced', async function (assert) {
      await addHostURL(await register(testRealm.url), 'gone.localhost');
      let served = await getSource('gone.localhost', '/hello.txt');
      assert.strictEqual(served.status, 200, 'served while it exists');

      await query(dbAdapter, [
        `DELETE FROM realm_host_urls WHERE host =`,
        param('gone.localhost'),
      ]);
      await notifyHostURLsChanged(dbAdapter, 'gone.localhost');

      assert.strictEqual(
        await statusOnceSettled('gone.localhost', '/hello.txt', 404),
        404,
        'no longer served',
      );
      assert.strictEqual(
        (await getPage('gone.localhost', '/')).status,
        404,
        'its page answers 404',
      );
    });

    test('a page on a site-domain host that names no host URL and no realm answers 404', async function (assert) {
      let home = await getPage('never-claimed.localhost', '/');
      assert.strictEqual(home.status, 404, 'a host never claimed');
      assert.ok(
        home.text.includes('@cardstack/host/config/environment'),
        'the page is the app, which shows its not-found page',
      );
      assert.strictEqual(
        (await getPage('never-claimed.localhost', '/some/page')).status,
        404,
        'at any path',
      );
      assert.strictEqual(
        (
          await request
            .head('/')
            .set('Host', 'never-claimed.localhost')
            .set('Accept', '*/*')
        ).status,
        404,
        'to a HEAD request that accepts anything',
      );

      // A realm whose registry URL is on the site domain is still served
      // there, also when visitors who aren't signed in can't read it.
      await mountRegistryRealm(PRIVATE_REALM_URL, 'private-localhost', {
        'test-owner': ['read', 'write'],
      });
      assert.strictEqual(
        (await getPage('private.localhost', '/')).status,
        200,
        'a realm at its registry URL',
      );
      assert.strictEqual(
        (
          await request
            .head('/')
            .set('Host', 'private.localhost')
            .set('Accept', '*/*')
        ).status,
        200,
        'a HEAD request to a realm at its registry URL',
      );

      assert.strictEqual(
        (await request.get('/').set('Accept', 'text/html')).status,
        200,
        "the realm server's own origin",
      );
    });

    test('deleting a realm deletes its host URLs', async function (assert) {
      let realmId = await register(`${testRealm.url}doomed/`);
      await addHostURL(realmId, 'doomed.localhost');

      await query(dbAdapter, [
        `DELETE FROM realm_registry WHERE id =`,
        param(realmId),
      ]);

      let rows = (await query(dbAdapter, [
        `SELECT count(*)::int AS count FROM realm_host_urls WHERE realm_id =`,
        param(realmId),
      ])) as { count: number }[];
      assert.strictEqual(rows[0].count, 0);
    });
  });
});
