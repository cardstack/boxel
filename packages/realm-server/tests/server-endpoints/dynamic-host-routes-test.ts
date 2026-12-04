import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import type { Test, SuperTest } from 'supertest';
import {
  HostRoutesReadError,
  param,
  parseSearchEntryQueryFromPayload,
  searchEntryWireQueryFromQuery,
  query,
  rri,
} from '@cardstack/runtime-common';
import type {
  CachingDefinitionLookup,
  LooseSingleCardDocument,
  Realm,
} from '@cardstack/runtime-common';
import { setupPermissionedRealmCached } from '../helpers/index.ts';
import type { PgAdapter } from '@cardstack/postgres';
import {
  HostRouteLookupError,
  visitorHostRouteLookups,
} from '../../lib/host-route-lookups.ts';
import {
  admitSearch,
  getSearchInFlight,
  resetSearchAdmissionForTests,
  setSearchAdmissionForTests,
} from '../../search-inflight.ts';

const realmURL = new URL('http://127.0.0.1:4444/dynamic-routes/');
const realmPath = realmURL.pathname;
const TYPE_NAMES = ['Post', 'Page', 'Category', 'Product', 'Aisle', 'Item'];
const CARD_DEF = { module: rri('@cardstack/base/card-api'), name: 'CardDef' };

function card(
  name: string,
  attributes: Record<string, unknown>,
  relationships?: Record<string, { links: { self: string } }>,
): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module: rri('../site'), name } },
    },
  };
}

// A site with one route of each dynamic kind beside fixed routes: a card id
// template, field matches (one with a `where`, two siblings sharing `/:slug`),
// a nested field match (one whose parent link is a computed link, one whose
// parent card also has a query-backed link to its children), and a dynamic
// redirect. Each card's isolated template
// prints its label, so a response shows which card it served.
function makeSiteFixture(): Record<string, string | LooseSingleCardDocument> {
  let labelled = (name: string, extra = '') => `
    export class ${name} extends CardDef {
      static displayName = '${name}';
      @field slug = contains(StringField);
      @field label = contains(StringField);
      ${extra}
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <p data-test-label>Served {{@model.label}}</p>
        </template>
      };
    }`;
  return {
    'site.gts': `
      import { CardDef, Component, field, contains, linksTo, linksToMany } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      ${labelled('Person')}
      ${labelled('Post', '@field status = contains(StringField);')}
      ${labelled('Page')}
      ${labelled(
        'Category',
        // A query-backed link is not a parent link, so the product's stored
        // category is the only one inferred.
        `@field products = linksToMany(() => Product, {
        query: { filter: { eq: { 'category.id': '$this.id' } } },
      });`,
      )}
      ${labelled('Product', '@field category = linksTo(() => Category);')}
      ${labelled('Aisle')}
      ${labelled('Bin', '@field aisle = linksTo(() => Aisle);')}
      ${labelled(
        'Item',
        `@field bin = linksTo(() => Bin);
      @field aisle = linksTo(() => Aisle, {
        computeVia: function (this: Item) {
          return this.bin?.aisle;
        },
      });`,
      )}
    `,
    'Person/robin.json': card('Person', { label: 'Robin' }),
    'Post/a.json': card('Post', {
      slug: 'hello',
      status: 'published',
      label: 'Post A',
    }),
    // Shares Post A's slug; Post A sorts first.
    'Post/b.json': card('Post', {
      slug: 'hello',
      status: 'published',
      label: 'Post B',
    }),
    'Post/draft.json': card('Post', {
      slug: 'unpublished',
      status: 'draft',
      label: 'Draft',
    }),
    // Slugs a URL path carries percent-encoded.
    'Post/cafe.json': card('Post', {
      slug: 'café',
      status: 'published',
      label: 'Cafe Post',
    }),
    'Post/spaced.json': card('Post', {
      slug: 'hello world',
      status: 'published',
      label: 'Spaced Post',
    }),
    'Page/about.json': card('Page', { slug: 'about', label: 'About' }),
    'Category/shoes.json': card('Category', { slug: 'shoes', label: 'Shoes' }),
    'Category/hats.json': card('Category', { slug: 'hats', label: 'Hats' }),
    'Product/trail.json': card(
      'Product',
      { slug: 'trail-runner', label: 'Trail Runner' },
      { category: { links: { self: '../Category/shoes' } } },
    ),
    // An item's aisle is computed through its bin.
    'Aisle/front.json': card('Aisle', { slug: 'front', label: 'Front' }),
    'Aisle/back.json': card('Aisle', { slug: 'back', label: 'Back' }),
    'Bin/one.json': card(
      'Bin',
      { slug: 'one', label: 'Bin One' },
      { aisle: { links: { self: '../Aisle/front' } } },
    ),
    'Item/hammer.json': card(
      'Item',
      { slug: 'hammer', label: 'Hammer' },
      { bin: { links: { self: '../Bin/one' } } },
    ),
    // A card at the realm root whose own path a `/:slug` route matches
    // without finding it.
    'loose.json': {
      data: {
        type: 'card',
        attributes: { slug: 'not-loose', label: 'Loose' },
        meta: { adoptsFrom: { module: rri('./site'), name: 'Page' } },
      },
    },
    'realm.json': {
      data: {
        type: 'card',
        attributes: {
          cardInfo: { name: 'Dynamic Routes Realm' },
          hostRoutingRules: [
            { path: '/fixed' },
            { path: '/tos', redirectTo: '/terms' },
            { path: '/people/:id', card: './Person/:id' },
            {
              path: '/posts/:slug',
              type: { module: './site', name: 'Post' },
              where: { eq: { status: 'published' } },
              match: { slug: ':slug' },
            },
            {
              path: '/c/:category',
              type: { module: './site', name: 'Category' },
              match: { slug: ':category' },
              routes: [
                {
                  path: '/:product',
                  type: { module: './site', name: 'Product' },
                  match: { slug: ':product' },
                },
              ],
            },
            {
              path: '/a/:aisle',
              type: { module: './site', name: 'Aisle' },
              match: { slug: ':aisle' },
              routes: [
                {
                  path: '/:item',
                  type: { module: './site', name: 'Item' },
                  match: { slug: ':item' },
                },
              ],
            },
            {
              path: '/u/:handle',
              redirectTo: '/people/:handle',
              statusCode: 301,
            },
            {
              path: '/:slug',
              type: { module: './site', name: 'Post' },
              match: { slug: ':slug' },
            },
            {
              path: '/:slug',
              type: { module: './site', name: 'Page' },
              match: { slug: ':slug' },
            },
          ],
        },
        relationships: {
          'hostRoutingRules.0.instance': { links: { self: './Page/about' } },
        },
        meta: {
          adoptsFrom: {
            module: rri('@cardstack/base/realm-config'),
            name: 'RealmConfig',
          },
        },
      },
    },
  };
}

// The definition lookup the test realm server and its realm read through,
// which the server keeps private.
function serverDefinitionLookup(testRealmServer: {
  testRealmServer: unknown;
}): CachingDefinitionLookup {
  return (
    testRealmServer.testRealmServer as {
      definitionLookup: CachingDefinitionLookup;
    }
  ).definitionLookup;
}

// The generic-Accept gate serves pages only for a published realm.
async function markRealmPublished(dbAdapter: PgAdapter, url: URL) {
  await dbAdapter.execute(`DELETE FROM realm_registry WHERE url = $1`, {
    bind: [url.href],
  });
  await dbAdapter.execute(
    `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url, last_published_at) VALUES ($1, 'published', $2, $3, $4, $5)`,
    {
      bind: [
        url.href,
        'dynamic-routes-published',
        'owner',
        'http://127.0.0.1:4444/dynamic-routes-source/',
        Date.now(),
      ],
    },
  );
}

// The SQL statements `run` sends to the database, from any connection, while
// it runs. Work that other code starts meanwhile is not counted.
async function statementsOf<T>(
  run: () => Promise<T>,
): Promise<{ result: T; statements: string[] }> {
  let storage = new AsyncLocalStorage<string[]>();
  let client = pg.Client.prototype as unknown as {
    query: (...args: unknown[]) => unknown;
  };
  let original = client.query;
  client.query = function (this: unknown, ...args: unknown[]) {
    let statements = storage.getStore();
    if (statements) {
      let sql = args[0];
      statements.push(
        typeof sql === 'string'
          ? sql
          : String((sql as { text?: unknown })?.text),
      );
    }
    return original.apply(this, args);
  };
  try {
    let statements: string[] = [];
    let result = await storage.run(statements, run);
    return { result, statements };
  } finally {
    client.query = original;
  }
}

// How many of `statements` read a realm's permissions, read a module's
// cached definitions, or count a search's matches.
function permissionReads(statements: string[]) {
  return statements.filter((sql) => sql.includes('realm_user_permissions'))
    .length;
}
function moduleReads(statements: string[]) {
  return statements.filter((sql) => /\bFROM\s+modules\b/i.test(sql)).length;
}
function counts(statements: string[]) {
  return statements.filter((sql) => sql.includes('COUNT(*)')).length;
}

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('serving a page through dynamic host routes', function (hooks) {
    let request: SuperTest<Test>;
    let testRealm: Realm;
    let definitionLookup: CachingDefinitionLookup;
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      realmURL,
      permissions: { '*': ['read'] },
      fileSystem: makeSiteFixture(),
      onRealmSetup(args) {
        request = args.request;
        testRealm = args.testRealm;
        definitionLookup = serverDefinitionLookup(args.testRealmServer);
        dbAdapter = args.dbAdapter;
      },
    });

    function hostConfig(text: string) {
      let match = text.match(
        /<meta name="@cardstack\/host\/config\/environment" content="([^"]+)"/,
      );
      if (!match) {
        throw new Error('the page has no config meta tag');
      }
      return JSON.parse(decodeURIComponent(match[1]));
    }

    hooks.beforeEach(async function () {
      await testRealm.indexing();
      // Cache the field-match types first, so most tests don't wait for a
      // module render.
      for (let name of TYPE_NAMES) {
        await definitionLookup.forRealm(testRealm).lookupDefinition({
          module: rri(`${realmURL.href}site`),
          name,
        });
      }
    });

    function page(path: string) {
      return request.get(`${realmPath}${path}`).set('Accept', 'text/html');
    }

    test('a search reads no more permissions or definitions for a filter that names more fields', async function (assert) {
      let postsWhere = (...conditions: { eq: Record<string, string> }[]) =>
        parseSearchEntryQueryFromPayload(
          searchEntryWireQueryFromQuery(
            {
              filter: {
                on: { module: rri(`${realmURL.href}site`), name: 'Post' },
                every: conditions,
              },
              page: { size: 10 },
            },
            { fields: ['item'] },
          ),
        );
      let slug = { eq: { slug: 'hello' } };
      let status = { eq: { status: 'published' } };
      // A search first, so the definitions are in the database's cache.
      await testRealm.searchEntries(postsWhere(slug, status));

      let oneField = await statementsOf(() =>
        testRealm.searchEntries(postsWhere(slug)),
      );
      let twoFields = await statementsOf(() =>
        testRealm.searchEntries(postsWhere(slug, status)),
      );
      assert.strictEqual(oneField.result.meta?.page?.total, 2, 'one field');
      assert.strictEqual(twoFields.result.meta?.page?.total, 2, 'two fields');
      assert.ok(
        permissionReads(oneField.statements) > 0,
        `a search reads permissions: ${JSON.stringify(oneField.statements, null, 2)}`,
      );
      assert.ok(
        moduleReads(oneField.statements) > 0,
        'a search reads definitions',
      );
      // Each field of a filter is more definition lookups, in the data query
      // and in the count. They share the search's read scope.
      assert.strictEqual(
        permissionReads(twoFields.statements),
        permissionReads(oneField.statements),
        `the permission reads of two fields: ${JSON.stringify(twoFields.statements, null, 2)}`,
      );
      assert.strictEqual(
        moduleReads(twoFields.statements),
        moduleReads(oneField.statements),
        'the definition reads of two fields',
      );
    });

    test('the route searches of one page request share their definition reads, and count no matches on a short page', async function (assert) {
      let post = { module: rri(`${realmURL.href}site`), name: 'Post' };
      let page = { module: rri(`${realmURL.href}site`), name: 'Page' };
      let searchPost = (
        search: ReturnType<typeof visitorHostRouteLookups>['search'],
      ) =>
        search({
          type: post,
          filter: {
            on: post,
            every: [{ eq: { slug: 'hello' } }, { eq: { status: 'published' } }],
          },
          linkFields: [],
        });
      // Another page request's search first, so the definitions are in
      // the database's cache.
      await searchPost(
        visitorHostRouteLookups({ realm: testRealm, visitorHeaders: {} })
          .search,
      );

      let { search } = visitorHostRouteLookups({
        realm: testRealm,
        visitorHeaders: {},
      });
      let first = await statementsOf(() => searchPost(search));
      assert.deepEqual(
        first.result.map((card) => card.cardHref),
        [`${realmURL.href}Post/a`, `${realmURL.href}Post/b`],
        'the search finds both posts with the slug',
      );
      assert.ok(
        moduleReads(first.statements) > 0,
        `the first search reads the definitions: ${JSON.stringify(first.statements, null, 2)}`,
      );
      assert.strictEqual(counts(first.statements), 0, 'no count');
      // A sibling's search in the same page request, on another type in
      // the same module.
      let second = await statementsOf(() =>
        search({
          type: page,
          filter: { on: page, every: [{ eq: { slug: 'about' } }] },
          linkFields: [],
        }),
      );
      assert.deepEqual(
        second.result.map((card) => card.cardHref),
        [`${realmURL.href}Page/about`],
        'the second search finds the page',
      );
      // The definitions and the realms' lookup contexts come from the first
      // search's reads. The realm still reads its permissions to admit the
      // request.
      assert.strictEqual(
        moduleReads(second.statements),
        0,
        `the second search reads no definitions: ${JSON.stringify(second.statements, null, 2)}`,
      );
      assert.ok(
        permissionReads(second.statements) < permissionReads(first.statements),
        'the second search reads no lookup context',
      );
      assert.strictEqual(counts(second.statements), 0, 'no count');
    });

    test('a search that takes its total from a short page counts only a full page', async function (assert) {
      let postsWithSlug = (size: number) =>
        parseSearchEntryQueryFromPayload(
          searchEntryWireQueryFromQuery(
            {
              filter: {
                on: { module: rri(`${realmURL.href}site`), name: 'Post' },
                eq: { slug: 'hello' },
              },
              page: { size },
            },
            { fields: ['item'] },
          ),
        );
      let short = await statementsOf(() =>
        testRealm.searchEntries(postsWithSlug(10), {
          totalFromShortPage: true,
        }),
      );
      assert.strictEqual(short.result.meta?.page?.total, 2, 'a short page');
      assert.strictEqual(counts(short.statements), 0, 'no count');

      let full = await statementsOf(() =>
        testRealm.searchEntries(postsWithSlug(1), {
          totalFromShortPage: true,
        }),
      );
      assert.strictEqual(full.result.meta?.page?.total, 2, 'a full page');
      assert.strictEqual(counts(full.statements), 1, 'one count');
    });

    test('a card id template serves its card', async function (assert) {
      let response = await page('people/robin');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Robin'), 'serves Robin');
    });

    test('a field match serves the card that sorts first', async function (assert) {
      let response = await page('posts/hello');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Post A'), 'serves Post A');
      assert.false(response.text.includes('Served Post B'));
    });

    test('a field match whose `where` excludes the card answers 404', async function (assert) {
      let response = await page('posts/unpublished');
      assert.strictEqual(response.status, 404);
      assert.false(response.text.includes('Served Draft'));
    });

    test('a sibling that finds no card falls through to the next one', async function (assert) {
      let response = await page('about');
      assert.strictEqual(response.status, 200);
      assert.true(
        response.text.includes('Served About'),
        'the Page route serves it',
      );
    });

    test('a nested route serves the child card within its parent', async function (assert) {
      let response = await page('c/shoes/trail-runner');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Trail Runner'));

      let parent = await page('c/shoes');
      assert.strictEqual(parent.status, 200);
      assert.true(parent.text.includes('Served Shoes'));

      let wrongParent = await page('c/hats/trail-runner');
      assert.strictEqual(
        wrongParent.status,
        404,
        'a child that does not belong to the parent is not served',
      );

      let category = hostConfig(response.text).hostDynamicRoutes?.routes.find(
        (route: { fullPath: string }) => route.fullPath === '/c/:category',
      );
      assert.deepEqual(
        category?.routes[0]?.parentLink,
        { field: 'category', side: 'child', kind: 'linksTo', inferred: true },
        "the stored link is inferred, and the category's query-backed products is not a candidate",
      );
    });

    test('a nested route whose parent link is a computed link serves the child card', async function (assert) {
      let response = await page('a/front/hammer');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Hammer'));
      let aisle = hostConfig(response.text).hostDynamicRoutes?.routes.find(
        (route: { fullPath: string }) => route.fullPath === '/a/:aisle',
      );
      assert.deepEqual(
        aisle?.routes[0]?.parentLink,
        { field: 'aisle', side: 'child', kind: 'linksTo', inferred: true },
        'the computed link is inferred as the parent link',
      );

      let wrongParent = await page('a/back/hammer');
      assert.strictEqual(
        wrongParent.status,
        404,
        'a child whose computed link names another card is not served',
      );
    });

    test('a dynamic redirect answers its status and fills its target', async function (assert) {
      let response = await page('u/robin?utm_source=newsletter');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        response.headers['location'],
        `${realmURL.origin}${realmPath}people/robin?utm_source=newsletter`,
      );
    });

    test('a path a route matches that finds no card answers 404', async function (assert) {
      let response = await page('posts/no-such-post');
      assert.strictEqual(response.status, 404);
      assert.false(
        Boolean(response.headers['etag']),
        'a 404 carries no validator',
      );
    });

    test("a card's own path is still served when a route matches it and finds nothing", async function (assert) {
      let response = await page('loose');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Loose'));
    });

    test('a path no route matches is served as before', async function (assert) {
      let response = await page('Post/b');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Post B'));
    });

    test('the trailing-slash form 308-redirects to the canonical form', async function (assert) {
      let response = await page('posts/hello/?x=1');
      assert.strictEqual(response.status, 308);
      assert.strictEqual(
        response.headers['location'],
        `${realmURL.origin}${realmPath}posts/hello?x=1`,
      );
    });

    test('fixed routes and redirects behave as before', async function (assert) {
      let fixed = await page('fixed');
      assert.strictEqual(fixed.status, 200);
      assert.true(fixed.text.includes('Served About'));

      let slash = await page('fixed/');
      assert.strictEqual(slash.status, 308);
      assert.strictEqual(
        slash.headers['location'],
        `${realmURL.origin}${realmPath}fixed`,
      );

      let redirect = await page('tos');
      assert.strictEqual(redirect.status, 302);
      assert.strictEqual(
        redirect.headers['location'],
        `${realmURL.origin}${realmPath}terms`,
      );
    });

    test('the dynamic routes are injected into the host config', async function (assert) {
      let response = await page('posts/hello');
      let match = response.text.match(
        /<meta name="@cardstack\/host\/config\/environment" content="([^"]+)"/,
      );
      assert.ok(match, 'the config meta tag is there');
      let config = JSON.parse(decodeURIComponent(match![1]));
      assert.strictEqual(config.hostDynamicRoutes?.realmURL, realmURL.href);
      assert.deepEqual(
        config.hostDynamicRoutes?.routes.map(
          (route: { kind: string; fullPath: string }) => [
            route.kind,
            route.fullPath,
          ],
        ),
        [
          ['fixed-card', '/fixed'],
          ['redirect', '/tos'],
          ['card-id', '/people/:id'],
          ['field-match', '/posts/:slug'],
          ['field-match', '/c/:category'],
          ['field-match', '/a/:aisle'],
          ['redirect', '/u/:handle'],
          ['field-match', '/:slug'],
          ['field-match', '/:slug'],
        ],
      );
      assert.deepEqual(
        config.hostRoutingMap.map((rule: { path: string }) => rule.path),
        [`${realmPath}fixed`, `${realmPath}tos`, `${realmPath}posts/hello`],
        'the fixed routing map keeps its shape, with the served path last',
      );
    });

    test('a path a dynamic route serves is a serve rule in the injected routing map', async function (assert) {
      function routingMap(text: string) {
        let match = text.match(
          /<meta name="@cardstack\/host\/config\/environment" content="([^"]+)"/,
        );
        assert.ok(match, 'the config meta tag is there');
        return JSON.parse(decodeURIComponent(match![1])).hostRoutingMap as {
          path: string;
          id?: string;
          redirectTo?: string;
        }[];
      }

      let response = await page('c/shoes/trail-runner');
      assert.strictEqual(response.status, 200);
      assert.deepEqual(
        routingMap(response.text).find(
          (rule) => rule.path === `${realmPath}c/shoes/trail-runner`,
        ),
        {
          path: `${realmPath}c/shoes/trail-runner`,
          id: `${realmURL.href}Product/trail`,
        },
        'the host app finds the served card for this path on first render',
      );

      let fixed = await page('fixed');
      assert.deepEqual(
        routingMap(fixed.text).map((rule) => rule.path),
        [`${realmPath}fixed`, `${realmPath}tos`],
        'a fixed route adds no rule',
      );

      let missing = await page('posts/unpublished');
      assert.strictEqual(missing.status, 404);
      assert.deepEqual(
        routingMap(missing.text).map((rule) => rule.path),
        [`${realmPath}fixed`, `${realmPath}tos`],
        'a path that resolves to nothing adds no rule',
      );
    });

    test('a slug that needs percent-encoding is served, and its rule has the path the host compares', async function (assert) {
      // The host's `/*path` catch-all receives the browser's
      // `location.pathname` unchanged: route-recognizer does not decode a
      // star segment. So the rule's path is the request path as it arrived,
      // percent-encoded.
      for (let [path, label, cardPath] of [
        ['posts/caf%C3%A9', 'Cafe Post', 'Post/cafe'],
        ['posts/hello%20world', 'Spaced Post', 'Post/spaced'],
      ]) {
        let response = await page(path);
        assert.strictEqual(response.status, 200, `${path} is served`);
        assert.true(response.text.includes(`Served ${label}`));
        let match = response.text.match(
          /<meta name="@cardstack\/host\/config\/environment" content="([^"]+)"/,
        );
        let map = JSON.parse(decodeURIComponent(match![1])).hostRoutingMap;
        assert.deepEqual(
          map.at(-1),
          { path: `${realmPath}${path}`, id: `${realmURL.href}${cardPath}` },
          `${path} has a serve rule`,
        );
      }
    });

    test('a route search takes a slot under the search ceiling, and a shed answers 429', async function (assert) {
      setSearchAdmissionForTests({ limit: 1, waitMs: 10 });
      let held = await admitSearch();
      try {
        assert.ok(held, 'the test holds the only slot');
        let shed = await page('posts/hello');
        assert.strictEqual(shed.status, 429, 'the shed search answers 429');
        assert.strictEqual(shed.headers['retry-after'], '1');
        held!();
        held = null;
        let served = await page('posts/hello');
        assert.strictEqual(served.status, 200, 'with a slot free, it serves');
        assert.strictEqual(getSearchInFlight(), 0, 'the slot is handed back');
      } finally {
        held?.();
        resetSearchAdmissionForTests();
      }
    });

    test('the first request after the definitions cache is cleared serves the page', async function (assert) {
      // What a server restart does: it clears the definitions cache, and the
      // realm boots on its existing index.
      await definitionLookup.clearRealmDefinitions(realmURL.href);
      testRealm.clearRealmIndexCaches();
      let response = await page('posts/hello');
      assert.strictEqual(
        response.status,
        200,
        'the request waits for the read',
      );
      assert.true(response.text.includes('Served Post A'), 'serves Post A');
    });

    test('on a published realm, the first request after the definitions cache is cleared serves the page', async function (assert) {
      // The page reads the routes the index stored, so neither the page nor
      // the prerender's import of a route type's module waits on a type.
      await markRealmPublished(dbAdapter, realmURL);
      await definitionLookup.clearRealmDefinitions(realmURL.href);
      testRealm.clearRealmIndexCaches();
      let response = await page('posts/hello');
      assert.strictEqual(
        response.status,
        200,
        'the request waits for the read',
      );
      assert.true(response.text.includes('Served Post A'), 'serves Post A');
    });

    test('no request reads a route type: the routes come from the index', async function (assert) {
      await markRealmPublished(dbAdapter, realmURL);
      // The definitions cache holds no route type, and every read of one
      // would wait until the test ends.
      await definitionLookup.clearRealmDefinitions(realmURL.href);
      testRealm.clearRealmIndexCaches();
      let release!: () => void;
      let held = new Promise<void>((resolve) => (release = resolve));
      let lookup = definitionLookup.lookupDefinitionEntryForRealm;
      definitionLookup.lookupDefinitionEntryForRealm = async function (
        this: CachingDefinitionLookup,
        ...args: Parameters<
          CachingDefinitionLookup['lookupDefinitionEntryForRealm']
        >
      ) {
        await held;
        return await lookup.apply(this, args);
      };
      try {
        let fixed = await page('fixed');
        assert.strictEqual(fixed.status, 200, 'a fixed route is served');
        let config = hostConfig(fixed.text);
        assert.true(
          config.hostDynamicRoutes?.routes.some(
            (route: { kind: string }) => route.kind === 'field-match',
          ),
          'with the whole tree, field-match routes included',
        );
        let module = await request.get(`${realmPath}site`).set('Accept', '*/*');
        assert.strictEqual(module.status, 200, 'a module import is served');
        assert.false(
          module.text.includes('<meta name="@cardstack'),
          'as the module',
        );
      } finally {
        release();
        definitionLookup.lookupDefinitionEntryForRealm = lookup;
      }
    });

    test('a path a route dropped for an unreadable type may answer gets 503 until an index reads the type', async function (assert) {
      // What an index written before the index stored the routes holds: each
      // field-match route is validated without its type, and dropped.
      await dbAdapter.execute(
        `UPDATE realm_meta SET value = value - 'hostRoutes' WHERE realm_url = $1`,
        { bind: [realmURL.href] },
      );
      testRealm.clearRealmIndexCaches();
      testRealm.__testOnlyAllowHostRoutesIndexNow();
      try {
        let dropped = await page('posts/no-such-post');
        assert.strictEqual(dropped.status, 503, 'not a 404');
        assert.strictEqual(dropped.headers['retry-after'], '30');
        let other = await page('Post/b');
        assert.strictEqual(
          other.status,
          200,
          "a card's own path is served as before",
        );
      } finally {
        // The read started an index of realm.json, which stores the tree.
        await testRealm.incrementalIndexing();
      }
      let missing = await page('posts/no-such-post');
      assert.strictEqual(missing.status, 404, 'once the index reads the type');
    });

    test('a page whose host routes can not be read from the index answers 503', async function (assert) {
      let getHostRoutes = testRealm.getHostRoutes;
      testRealm.getHostRoutes = async () => {
        throw new HostRoutesReadError('the index can not be read');
      };
      try {
        let fixed = await page('fixed');
        assert.strictEqual(fixed.status, 503, 'a fixed route');
        assert.strictEqual(fixed.headers['retry-after'], '30');
        let dynamic = await page('posts/hello');
        assert.strictEqual(dynamic.status, 503, 'a dynamic route');
      } finally {
        testRealm.getHostRoutes = getHostRoutes;
      }
    });

    test('a file of the realm a route pattern covers is served as before', async function (assert) {
      for (let path of ['site', 'site.gts']) {
        let response = await page(path);
        assert.strictEqual(response.status, 200, `${path} gets the page`);
      }
      let missing = await page('no-such-thing');
      assert.strictEqual(missing.status, 404, 'a path no file has: 404');
    });

    test('a generic-Accept request of a published realm goes through the dynamic routes', async function (assert) {
      await markRealmPublished(dbAdapter, realmURL);
      let generic = (path: string) =>
        request.get(`${realmPath}${path}`).set('Accept', '*/*');

      let served = await generic('posts/hello');
      assert.strictEqual(served.status, 200, 'a routed path is served');
      assert.true(served.text.includes('Served Post A'));

      let redirected = await generic('u/robin');
      assert.strictEqual(redirected.status, 301, 'a dynamic redirect answers');

      let module = await generic('site');
      assert.strictEqual(module.status, 200, 'a module is still served');
      assert.false(
        module.text.includes('<meta name="@cardstack'),
        'as the module, not the page',
      );

      let missing = await generic('posts/no-such-post');
      assert.strictEqual(missing.status, 404, 'a path that finds nothing: 404');
    });

    test('a failed lookup answers 503, and a rate-limited one 429', async function (assert) {
      let handle = testRealm.handle;
      let status = 500;
      testRealm.handle = async (req: Request) => {
        if (new URL(req.url).pathname.endsWith('/_search')) {
          return new Response('', {
            status,
            headers: status === 429 ? { 'Retry-After': '30' } : {},
          });
        }
        return handle(req);
      };
      try {
        let failed = await page('posts/hello');
        assert.strictEqual(failed.status, 503, 'a failed search answers 503');
        assert.false(failed.text.includes('<meta name="@cardstack'));

        status = 429;
        let limited = await page('posts/hello');
        assert.strictEqual(limited.status, 429, 'a rate limit answers 429');
        assert.strictEqual(limited.headers['retry-after'], '30');

        let byId = await page('people/robin');
        assert.strictEqual(
          byId.status,
          200,
          'a route that does not search is not affected',
        );
      } finally {
        testRealm.handle = handle;
      }
    });
  });

  module('host route lookups as an anonymous visitor', function (hooks) {
    let privateRealmURL = new URL('http://127.0.0.1:4444/private-routes/');
    let testRealm: Realm;

    setupPermissionedRealmCached(hooks, {
      realmURL: privateRealmURL,
      permissions: { '@owner:localhost': ['read', 'write', 'realm-owner'] },
      fileSystem: {
        'Thing/one.json': {
          data: {
            type: 'card',
            attributes: { cardInfo: { name: 'One' } },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/card-api'),
                name: 'CardDef',
              },
            },
          },
        },
      },
      onRealmSetup(args) {
        testRealm = args.testRealm;
      },
    });

    test('an address that holds a file other than a card is a miss', async function (assert) {
      let handle = testRealm.handle;
      testRealm.handle = async () =>
        new Response(
          JSON.stringify({
            data: {
              type: 'file-meta',
              id: `${privateRealmURL.href}docs/readme.md`,
              attributes: {},
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      try {
        let { load } = visitorHostRouteLookups({
          realm: testRealm,
          visitorHeaders: {},
        });
        assert.strictEqual(
          await load({
            cardHref: `${privateRealmURL.href}docs/readme.md`,
            linkFields: [],
          }),
          undefined,
          'the load resolves to no card',
        );
      } finally {
        testRealm.handle = handle;
      }
    });

    test('a card the visitor cannot read is a miss, and a search the realm refuses is an error', async function (assert) {
      let { load, search } = visitorHostRouteLookups({
        realm: testRealm,
        visitorHeaders: {},
      });
      assert.strictEqual(
        await load({
          cardHref: `${privateRealmURL.href}Thing/one`,
          linkFields: [],
        }),
        undefined,
        'the load resolves to no card',
      );
      await assert.rejects(
        search({
          type: CARD_DEF,
          filter: {
            on: CARD_DEF,
            eq: { 'cardInfo.name': 'One' },
          },
          linkFields: [],
        }),
        (error: unknown) =>
          error instanceof HostRouteLookupError && error.status === 503,
        'the refused search rejects with a 503 error',
      );
    });
  });

  module('an alias route', function (hooks) {
    const aliasRealmURL = new URL('http://127.0.0.1:4444/alias-routes/');
    const aliasRealmPath = aliasRealmURL.pathname;
    let request: SuperTest<Test>;
    let testRealm: Realm;
    let definitionLookup: CachingDefinitionLookup;

    // Aliases (`statusCode: 301`) in front of a nested field match, a field
    // match with a `where`, and a card id template the `where` sends drafts
    // to. Notes fit no route but their alias. A memo's canonical address is
    // its alias's own path, and a gadget's goes through its link to a
    // category. Two products share a slug, so their address serves the one
    // that sorts first.
    function makeAliasFixture(): Record<
      string,
      string | LooseSingleCardDocument
    > {
      let labelled = (name: string, extra = '') => `
        export class ${name} extends CardDef {
          static displayName = '${name}';
          @field slug = contains(StringField);
          @field label = contains(StringField);
          ${extra}
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <p data-test-label>Served {{@model.label}}</p>
            </template>
          };
        }`;
      return {
        'site.gts': `
          import { CardDef, Component, field, contains, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          ${labelled('Category')}
          ${labelled('Product', '@field category = linksTo(() => Category);')}
          ${labelled('Post', '@field status = contains(StringField);')}
          ${labelled('Note')}
          ${labelled('Memo')}
          ${labelled(
            'Gadget',
            // A field match filters through the link, so its target is in
            // the search doc.
            '@field category = linksTo(() => Category, { searchable: true });',
          )}
        `,
        'Category/shoes.json': card('Category', {
          slug: 'shoes',
          label: 'Shoes',
        }),
        'Product/trail.json': card(
          'Product',
          { slug: 'trail-runner', label: 'Trail Runner' },
          { category: { links: { self: '../Category/shoes' } } },
        ),
        // Shares Product/trail's slug and category; Product/trail sorts
        // first.
        'Product/trail2.json': card(
          'Product',
          { slug: 'trail-runner', label: 'Second Trail Runner' },
          { category: { links: { self: '../Category/shoes' } } },
        ),
        'Post/hello.json': card('Post', {
          slug: 'hello',
          status: 'published',
          label: 'Hello Post',
        }),
        'Post/draft.json': card('Post', {
          slug: 'draft-one',
          status: 'draft',
          label: 'Draft Post',
        }),
        'Note/one.json': card('Note', { slug: 'one', label: 'Note One' }),
        'Memo/x.json': card('Memo', { slug: 'x', label: 'Memo X' }),
        'Gadget/boot.json': card(
          'Gadget',
          { slug: 'boot', label: 'Boot Gadget' },
          { category: { links: { self: '../Category/shoes' } } },
        ),
        'realm.json': {
          data: {
            type: 'card',
            attributes: {
              cardInfo: { name: 'Alias Routes Realm' },
              hostRoutingRules: [
                { path: '/p/:id', card: './Product/:id', statusCode: 301 },
                { path: '/a/:id', card: './Post/:id', statusCode: 301 },
                { path: '/n/:id', card: './Note/:id', statusCode: 301 },
                {
                  path: '/c/:category',
                  type: { module: './site', name: 'Category' },
                  match: { slug: ':category' },
                  routes: [
                    {
                      path: '/:product',
                      type: { module: './site', name: 'Product' },
                      match: { slug: ':product' },
                    },
                  ],
                },
                {
                  path: '/posts/:slug',
                  type: { module: './site', name: 'Post' },
                  where: { eq: { status: 'published' } },
                  match: { slug: ':slug' },
                },
                { path: '/archive/:id', card: './Post/:id' },
                // An alias and a later route that give the same path.
                { path: '/m/:id', card: './Memo/:id', statusCode: 301 },
                { path: '/m/:key', card: './Memo/:key' },
                // A field match through a link.
                {
                  path: '/gadget/:id',
                  card: './Gadget/:id',
                  statusCode: 301,
                },
                {
                  path: '/g/:cat/:slug',
                  type: { module: './site', name: 'Gadget' },
                  match: { 'category.slug': ':cat', slug: ':slug' },
                },
              ],
            },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/base/realm-config'),
                name: 'RealmConfig',
              },
            },
          },
        },
      };
    }

    setupPermissionedRealmCached(hooks, {
      realmURL: aliasRealmURL,
      permissions: { '*': ['read'] },
      fileSystem: makeAliasFixture(),
      onRealmSetup(args) {
        request = args.request;
        testRealm = args.testRealm;
        definitionLookup = serverDefinitionLookup(args.testRealmServer);
      },
    });

    hooks.beforeEach(async function () {
      await testRealm.indexing();
      for (let name of ['Category', 'Product', 'Post', 'Gadget']) {
        await definitionLookup.forRealm(testRealm).lookupDefinition({
          module: rri(`${aliasRealmURL.href}site`),
          name,
        });
      }
    });

    function page(path: string) {
      return request.get(`${aliasRealmPath}${path}`).set('Accept', 'text/html');
    }

    test("an alias answers 301 to the card's field-match address", async function (assert) {
      let response = await page('a/hello?utm_source=newsletter');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        response.headers.location,
        `${aliasRealmURL.origin}${aliasRealmPath}posts/hello?utm_source=newsletter`,
        'to the canonical address under the mount, with the query string',
      );
    });

    test('an alias answers 301 to a nested address, its parent filled from the link', async function (assert) {
      let response = await page('p/trail');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        new URL(response.headers.location).pathname,
        `${aliasRealmPath}c/shoes/trail-runner`,
      );
      let target = await page('c/shoes/trail-runner');
      assert.strictEqual(target.status, 200, 'the target serves the card');
      assert.true(target.text.includes('Served Trail Runner'));
    });

    test("a card that fails the canonical route's where goes to the next route that fits", async function (assert) {
      let response = await page('a/draft');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        new URL(response.headers.location).pathname,
        `${aliasRealmPath}archive/draft`,
      );
    });

    test('an alias whose canonical address is its own path serves the card', async function (assert) {
      let response = await page('m/x');
      assert.strictEqual(response.status, 200, 'no redirect to itself');
      assert.true(response.text.includes('Served Memo X'));

      let slashed = await page('m/x/');
      assert.strictEqual(slashed.status, 308, 'the trailing-slash form');
      assert.strictEqual(
        new URL(slashed.headers.location, aliasRealmURL).pathname,
        `${aliasRealmPath}m/x`,
        'goes to the path without the slash',
      );
    });

    test('an alias reads a value through a link, also when the search leaves out the linked cards', async function (assert) {
      let response = await page('gadget/boot');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        new URL(response.headers.location).pathname,
        `${aliasRealmPath}g/shoes/boot`,
      );

      // Under load the realm answers a search with links only: the
      // response carries each result's own card and none it links to.
      let handle = testRealm.handle;
      let searches = 0;
      testRealm.handle = async (req: Request) => {
        let response = await handle(req);
        if (!response || !new URL(req.url).pathname.endsWith('/_search')) {
          return response;
        }
        searches++;
        let doc = await response.json();
        let items = new Set(
          (doc.data ?? []).map(
            (entry: { relationships?: { item?: { data?: { id: string } } } }) =>
              entry.relationships?.item?.data?.id,
          ),
        );
        doc.included = (doc.included ?? []).filter(
          (resource: { type: string; id: string }) =>
            resource.type !== 'card' || items.has(resource.id),
        );
        return new Response(JSON.stringify(doc), {
          status: response.status,
          headers: response.headers,
        });
      };
      try {
        let degraded = await page('gadget/boot');
        assert.true(searches > 0, 'the canonical address was searched');
        assert.strictEqual(degraded.status, 301);
        assert.strictEqual(
          new URL(degraded.headers.location).pathname,
          `${aliasRealmPath}g/shoes/boot`,
          'the same address as with the linked cards in the response',
        );
      } finally {
        testRealm.handle = handle;
      }
    });

    test('an alias whose card fits no other route serves the card', async function (assert) {
      let response = await page('n/one');
      assert.strictEqual(response.status, 200);
      assert.true(response.text.includes('Served Note One'));
    });

    test('a failed lookup of the canonical address serves the card at the alias path', async function (assert) {
      let handle = testRealm.handle;
      let status = 500;
      testRealm.handle = async (req: Request) => {
        if (new URL(req.url).pathname.endsWith('/_search')) {
          return new Response('', {
            status,
            headers: status === 429 ? { 'Retry-After': '30' } : {},
          });
        }
        return handle(req);
      };
      try {
        let failed = await page('a/hello');
        assert.strictEqual(failed.status, 200, 'a failed search');
        assert.true(failed.text.includes('Served Hello Post'));
        status = 429;
        let limited = await page('a/hello');
        assert.strictEqual(limited.status, 200, 'a rate limit');
        assert.true(limited.text.includes('Served Hello Post'));
      } finally {
        testRealm.handle = handle;
      }
    });

    test('while a route is dropped for an unreadable type, an alias serves its card at its own path', async function (assert) {
      // The canonical route of a published post is dropped, so the walk
      // would reach the archive route, which isn't canonical.
      let getHostRoutes = testRealm.getHostRoutes;
      testRealm.getHostRoutes = async function (this: Realm) {
        let validation = await getHostRoutes.call(this);
        let posts = validation.routes.find(
          (route) => route.fullPath === '/posts/:slug',
        )!;
        return {
          routes: validation.routes.filter((route) => route !== posts),
          warnings: [
            ...validation.warnings,
            {
              code: 'type-unavailable' as const,
              message: 'The definition of Post could not be read',
              position: posts.position,
              path: '/posts/:slug',
              dropped: true,
            },
          ],
        };
      };
      try {
        let response = await page('a/hello');
        assert.strictEqual(response.status, 200, 'no permanent redirect');
        assert.true(response.text.includes('Served Hello Post'));
      } finally {
        testRealm.getHostRoutes = getHostRoutes;
      }
    });

    test("the first alias request after the definitions cache is cleared answers 301 to the card's canonical address", async function (assert) {
      // What a server restart does: it clears the definitions cache, and the
      // realm boots on its existing index. The alias route needs no type,
      // but the card's canonical route is a field match.
      await definitionLookup.clearRealmDefinitions(aliasRealmURL.href);
      testRealm.clearRealmIndexCaches();
      let response = await page('a/hello');
      assert.strictEqual(
        response.status,
        301,
        'the request waits for the route types',
      );
      assert.strictEqual(
        new URL(response.headers.location).pathname,
        `${aliasRealmPath}posts/hello`,
      );
    });

    test('an alias whose canonical address serves another card with the same value serves its own card', async function (assert) {
      let shared = await page('c/shoes/trail-runner');
      assert.true(
        shared.text.includes('Served Trail Runner'),
        'the shared address serves the card that sorts first',
      );
      assert.false(shared.text.includes('Served Second Trail Runner'));

      let first = await page('p/trail');
      assert.strictEqual(first.status, 301, 'the first card redirects');

      let second = await page('p/trail2');
      assert.strictEqual(second.status, 200, 'the second card does not');
      assert.true(second.text.includes('Served Second Trail Runner'));
    });
  });

  module('dynamic routes on a host URL with a path prefix', function (hooks) {
    // A Boxel Space serves the realm under a path prefix of its host. The
    // server routes the request in the realm's own terms, so each address it
    // answers with must have the prefix again.
    const SPACE_HOST = 'space.localhost';
    const SPACE_PREFIX = '/shop/';
    const SPACE_HOST_URL = `http://${SPACE_HOST}${SPACE_PREFIX}`;
    let request: SuperTest<Test>;
    let testRealm: Realm;
    let definitionLookup: CachingDefinitionLookup;
    let dbAdapter: PgAdapter;

    // The site of the first module, with an alias in front of the posts
    // route, and a card whose template links to a person and a post with
    // `hrefTo`.
    function makePrefixedSiteFixture(): Record<
      string,
      string | LooseSingleCardDocument
    > {
      let fixture = makeSiteFixture();
      let config = fixture['realm.json'] as LooseSingleCardDocument;
      (config.data.attributes!.hostRoutingRules as unknown[]).push({
        path: '/p/:id',
        card: './Post/:id',
        statusCode: 301,
      });
      return {
        ...fixture,
        'directory.gts': `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";
          import { hrefTo } from "@cardstack/base/href-to";
          import { Person, Post } from "./site";
          export class Directory extends CardDef {
            @field person = linksTo(() => Person);
            @field post = linksTo(() => Post);
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <a data-link-person href={{hrefTo @model.person}}>Person</a>
                <a data-link-post href={{hrefTo @model.post}}>Post</a>
              </template>
            };
          }
        `,
        'Directory/main.json': {
          data: {
            type: 'card',
            attributes: {},
            relationships: {
              person: { links: { self: '../Person/robin' } },
              post: { links: { self: '../Post/a' } },
            },
            meta: {
              adoptsFrom: { module: rri('../directory'), name: 'Directory' },
            },
          },
        },
      };
    }

    setupPermissionedRealmCached(hooks, {
      realmURL,
      permissions: { '*': ['read'] },
      fileSystem: makePrefixedSiteFixture(),
      onRealmSetup(args) {
        request = args.request;
        testRealm = args.testRealm;
        definitionLookup = serverDefinitionLookup(args.testRealmServer);
        dbAdapter = args.dbAdapter;
      },
    });

    hooks.beforeEach(async function () {
      await testRealm.indexing();
      for (let name of TYPE_NAMES) {
        await definitionLookup.forRealm(testRealm).lookupDefinition({
          module: rri(`${realmURL.href}site`),
          name,
        });
      }
      let rows = (await query(dbAdapter, [
        `SELECT id FROM realm_registry WHERE url =`,
        param(realmURL.href),
      ])) as { id: string }[];
      let realmId = rows[0]?.id;
      if (!realmId) {
        rows = (await query(dbAdapter, [
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
          param(realmURL.href),
          `, 'source', `,
          param(`test/${realmURL.href}`),
          `, 'test-owner') RETURNING id`,
        ])) as { id: string }[];
        realmId = rows[0].id;
      }
      await query(dbAdapter, [
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realmId),
        `, 'boxel-space', `,
        param(SPACE_HOST),
        `, `,
        param(SPACE_PREFIX),
        `, true, '@test-owner:localhost')`,
      ]);
    });

    function page(path: string) {
      return request
        .get(`${SPACE_PREFIX}${path}`)
        .set('Host', SPACE_HOST)
        .set('Accept', 'text/html');
    }

    function hostConfig(text: string) {
      let match = text.match(
        /<meta name="@cardstack\/host\/config\/environment" content="([^"]+)"/,
      );
      if (!match) {
        throw new Error('the page has no config meta tag');
      }
      return JSON.parse(decodeURIComponent(match[1]));
    }

    function attr(html: string, tagPattern: RegExp, name: string) {
      let tag = html.match(tagPattern)?.[0];
      return tag?.match(new RegExp(`${name}="([^"]*)"`))?.[1];
    }

    test('a card id template, a field match and a nested route serve their cards', async function (assert) {
      let person = await page('people/robin');
      assert.strictEqual(person.status, 200, person.text.slice(0, 300));
      assert.true(person.text.includes('Served Robin'), 'card id template');

      let post = await page('posts/hello');
      assert.strictEqual(post.status, 200, post.text.slice(0, 300));
      assert.true(post.text.includes('Served Post A'), 'field match');

      let product = await page('c/shoes/trail-runner');
      assert.strictEqual(product.status, 200, product.text.slice(0, 300));
      assert.true(product.text.includes('Served Trail Runner'), 'nested');

      let missing = await page('posts/no-such-post');
      assert.strictEqual(missing.status, 404);
    });

    test('the trailing-slash form 308-redirects to the canonical form under the prefix', async function (assert) {
      let response = await page('posts/hello/?x=1');
      assert.strictEqual(response.status, 308);
      assert.strictEqual(
        response.headers['location'],
        `${SPACE_HOST_URL}posts/hello?x=1`,
      );
    });

    test("an alias answers 301 to the card's canonical address under the prefix", async function (assert) {
      let response = await page('p/a?utm_source=newsletter');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        response.headers['location'],
        `${SPACE_HOST_URL}posts/hello?utm_source=newsletter`,
      );
    });

    test('a dynamic redirect fills its target under the prefix', async function (assert) {
      let response = await page('u/robin?utm_source=newsletter');
      assert.strictEqual(response.status, 301);
      assert.strictEqual(
        response.headers['location'],
        `${SPACE_HOST_URL}people/robin?utm_source=newsletter`,
      );
    });

    test("hrefTo addresses in the stored HTML name the host URL's prefix", async function (assert) {
      let response = await page('Directory/main');
      assert.strictEqual(response.status, 200, response.text.slice(0, 300));
      assert.strictEqual(
        attr(response.text, /<a [^>]*data-link-person[^>]*>/, 'href'),
        `${SPACE_HOST_URL}people/robin`,
      );
      assert.strictEqual(
        attr(response.text, /<a [^>]*data-link-post[^>]*>/, 'href'),
        `${SPACE_HOST_URL}posts/hello`,
      );
      assert.false(
        response.text.includes(realmURL.href),
        'the realm URL appears nowhere in the page',
      );
    });

    test("the injected dynamic routes and routing map name the host URL's prefix", async function (assert) {
      let response = await page('posts/hello');
      assert.strictEqual(response.status, 200, response.text.slice(0, 300));
      let config = hostConfig(response.text);
      assert.strictEqual(config.hostDynamicRoutes?.realmURL, SPACE_HOST_URL);
      assert.false(
        JSON.stringify(config.hostDynamicRoutes.routes).includes(realmURL.href),
        "the routes don't name the realm URL",
      );
      assert.deepEqual(
        config.hostRoutingMap.map((rule: { path: string }) => rule.path),
        [
          `${SPACE_PREFIX}fixed`,
          `${SPACE_PREFIX}tos`,
          `${SPACE_PREFIX}posts/hello`,
        ],
        'the routing map has the prefix, with the served path last',
      );
    });
  });
});
