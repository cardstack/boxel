import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Test, SuperTest } from 'supertest';
import { param, query, rri } from '@cardstack/runtime-common';
import type { LooseSingleCardDocument, Realm } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { setupPermissionedRealmCached } from '../helpers/index.ts';
import {
  renderSteps,
  setHostRouteTelemetrySink,
  type HostRouteTelemetryEvent,
  type HostRouteTelemetryStep,
} from '../../lib/host-route-telemetry.ts';

const realmURL = new URL('http://127.0.0.1:4444/route-telemetry/');
const realmPath = realmURL.pathname;
const siteHost = 'route-telemetry.localhost';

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

function makeSiteFixture(): Record<string, string | LooseSingleCardDocument> {
  return {
    'site.gts': `
      import { CardDef, field, contains, linksTo } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      export class Person extends CardDef {
        @field slug = contains(StringField);
      }
      export class Post extends CardDef {
        @field slug = contains(StringField);
      }
      export class Page extends CardDef {
        @field slug = contains(StringField);
      }
      export class Category extends CardDef {
        @field slug = contains(StringField);
      }
      export class Product extends CardDef {
        @field slug = contains(StringField);
        @field category = linksTo(() => Category);
      }
    `,
    'Person/sample-person.json': card('Person', { slug: 'sample-person' }),
    'Post/hello.json': card('Post', { slug: 'hello' }),
    'Page/about.json': card('Page', { slug: 'about' }),
    'Category/shoes.json': card('Category', { slug: 'shoes' }),
    'Category/hats.json': card('Category', { slug: 'hats' }),
    'Product/trail.json': card(
      'Product',
      { slug: 'trail-runner' },
      { category: { links: { self: '../Category/shoes' } } },
    ),
    'realm.json': {
      data: {
        type: 'card',
        attributes: {
          cardInfo: { name: 'Route Telemetry Realm' },
          hostRoutingRules: [
            { path: '/people/:id', card: './Person/:id' },
            {
              path: '/posts/:slug',
              type: { module: './site', name: 'Post' },
              match: { slug: ':slug' },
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
            { path: '/old', redirectTo: '/posts/hello' },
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

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module(
    'telemetry for a page request the host routes answer',
    function (hooks) {
      let request: SuperTest<Test>;
      let testRealm: Realm;
      let dbAdapter: PgAdapter;
      let events: HostRouteTelemetryEvent[] = [];

      setupPermissionedRealmCached(hooks, {
        realmURL,
        permissions: { '*': ['read'] },
        fileSystem: makeSiteFixture(),
        onRealmSetup(args) {
          request = args.request;
          testRealm = args.testRealm;
          dbAdapter = args.dbAdapter;
        },
      });

      hooks.beforeEach(async function () {
        await testRealm.indexing();
        events = [];
        setHostRouteTelemetrySink((event) => events.push(event));
      });

      hooks.afterEach(function () {
        setHostRouteTelemetrySink(undefined);
      });

      async function page(path: string) {
        let response = await request
          .get(`${realmPath}${path}`)
          .set('Accept', 'text/html');
        let recorded = events.filter((event) => event.path === `/${path}`);
        return { response, recorded };
      }

      // Mounts the realm at the root of a host URL.
      async function addHostURL() {
        let [{ id }] = (await query(dbAdapter, [
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
          param(realmURL.href),
          `, 'source', 'route-telemetry', 'owner')`,
          `ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url RETURNING id`,
        ])) as { id: string }[];
        await query(dbAdapter, [
          `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
          param(id),
          `, 'site-name', `,
          param(siteHost),
          `, '/', true, 'owner')`,
        ]);
      }

      function stepsOf(
        event: HostRouteTelemetryEvent,
      ): HostRouteTelemetryStep[] {
        return JSON.parse(event.steps!);
      }

      function assertTimings(assert: Assert, event: HostRouteTelemetryEvent) {
        for (let key of [
          'matchMs',
          'lookupMs',
          'resolveMs',
          'serveMs',
          'totalMs',
        ] as const) {
          let value = event[key];
          assert.true(
            typeof value === 'number' && value >= 0,
            `${key} is a time in milliseconds`,
          );
        }
      }

      test('a served field match records its route, its search and the card it chose', async function (assert) {
        let { response, recorded } = await page('posts/hello');
        assert.strictEqual(response.status, 200);
        assert.strictEqual(recorded.length, 1, 'one record for the request');
        let [event] = recorded;
        assert.strictEqual(event.realmURL, realmURL.href);
        assert.strictEqual(event.hostURL, null);
        assert.strictEqual(event.requestedURL, `${realmURL.href}posts/hello`);
        assert.strictEqual(event.resolution, 'card');
        assert.strictEqual(event.outcome, 'served');
        assert.strictEqual(event.status, 200);
        assert.strictEqual(event.routePath, '/posts/:slug');
        assert.strictEqual(event.routeKind, 'field-match');
        assert.strictEqual(event.routePosition, '1');
        assert.strictEqual(event.cardURL, `${realmURL.href}Post/hello`);
        assert.strictEqual(event.lookupCount, 1);
        assert.strictEqual(event.missedSiblings, 0);
        assertTimings(assert, event);

        let steps = stepsOf(event);
        assert.strictEqual(steps.length, 1);
        let [step] = steps;
        assert.strictEqual(step.outcome, 'resolved');
        assert.strictEqual(step.lookup, 'search');
        assert.strictEqual(step.results, 1);
        assert.strictEqual(step.card, `${realmURL.href}Post/hello`);
        assert.true(
          JSON.stringify(step.filter).includes('"slug":"hello"'),
          'the step carries the filter it ran',
        );
        assert.strictEqual(typeof step.ms, 'number', 'the lookup is timed');
      });

      test('a card id template records its load and the read check', async function (assert) {
        let { response, recorded } = await page('people/sample-person');
        assert.strictEqual(response.status, 200);
        let [event] = recorded;
        assert.strictEqual(event.routeKind, 'card-id');
        let [step] = stepsOf(event);
        assert.strictEqual(step.lookup, 'load');
        assert.strictEqual(
          step.loadURL,
          `${realmURL.href}Person/sample-person`,
        );
        assert.true(step.found);
        assert.strictEqual(step.read, 'allowed');
      });

      test('a sibling fall-through records the sibling that missed before the one that served', async function (assert) {
        let { response, recorded } = await page('about');
        assert.strictEqual(response.status, 200);
        assert.strictEqual(recorded.length, 1);
        let [event] = recorded;
        assert.strictEqual(event.outcome, 'served');
        assert.strictEqual(event.routePath, '/:slug');
        assert.strictEqual(event.routePosition, '3');
        assert.strictEqual(event.cardURL, `${realmURL.href}Page/about`);
        assert.strictEqual(event.missedSiblings, 1);
        assert.strictEqual(event.lookupCount, 2);
        assertTimings(assert, event);

        let steps = stepsOf(event);
        assert.deepEqual(
          steps.map((step) => [step.position, step.outcome, step.reason]),
          [
            ['2', 'miss', 'no-results'],
            ['3', 'resolved', undefined],
          ],
        );
        assert.strictEqual(steps[0].results, 0);
      });

      test('a path a route matches that finds no card records a 404', async function (assert) {
        let { response, recorded } = await page('posts/missing');
        assert.strictEqual(response.status, 404);
        assert.strictEqual(recorded.length, 1);
        let [event] = recorded;
        assert.strictEqual(event.resolution, 'nothing');
        assert.strictEqual(event.nothingReason, 'every-route-missed');
        assert.strictEqual(event.outcome, 'not-found');
        assert.strictEqual(event.status, 404);
        assert.strictEqual(event.cardURL, null);
        assert.strictEqual(event.missedSiblings, 1);
        assertTimings(assert, event);
      });

      test('a nested route records the membership check that passed', async function (assert) {
        let { response, recorded } = await page('c/shoes/trail-runner');
        assert.strictEqual(response.status, 200);
        let [event] = recorded;
        assert.strictEqual(event.outcome, 'served');
        assert.strictEqual(event.routePosition, '4.0');
        assert.strictEqual(event.membershipFailures, 0);
        let steps = stepsOf(event);
        assert.deepEqual(
          steps.map((step) => [step.position, step.outcome, step.membership]),
          [
            ['4', 'resolved', undefined],
            ['4.0', 'resolved', 'passed'],
          ],
        );
      });

      test('a child card under the wrong parent records the membership check that failed', async function (assert) {
        let { response, recorded } = await page('c/hats/trail-runner');
        assert.strictEqual(response.status, 404);
        let [event] = recorded;
        assert.strictEqual(event.outcome, 'not-found');
        assert.strictEqual(event.membershipFailures, 1);
        assert.strictEqual(
          event.routePath,
          null,
          'the parent route that resolved did not answer',
        );
        assert.strictEqual(event.routeKind, null);
        assert.strictEqual(event.routePosition, null);
        let child = stepsOf(event).find((step) => step.position === '4.0');
        assert.strictEqual(child?.outcome, 'miss');
        assert.strictEqual(child?.reason, 'not-in-parent');
        assert.strictEqual(child?.membership, 'failed');
      });

      test('a fixed redirect records the path the request came in on', async function (assert) {
        let { response, recorded } = await page('old/');
        assert.strictEqual(response.status, 302, response.text);
        assert.strictEqual(recorded.length, 1);
        let [event] = recorded;
        assert.strictEqual(event.resolution, 'fixed');
        assert.strictEqual(event.routeKind, 'redirect');
        assert.strictEqual(event.routePath, '/old');
        assert.strictEqual(event.path, '/old/', 'the trailing slash is kept');
        assert.strictEqual(event.requestedURL, `${realmURL.href}old/`);
        assert.strictEqual(event.outcome, 'redirected');
        assert.strictEqual(event.redirectPath, `${realmPath}posts/hello`);
      });

      test('a redirect on a host URL records the path the visitor is sent to', async function (assert) {
        await addHostURL();
        let response = await request
          .get('/old')
          .set('Host', siteHost)
          .set('Accept', 'text/html');
        assert.strictEqual(response.status, 302, response.text);
        assert.strictEqual(
          new URL(response.headers.location, `http://${siteHost}/`).pathname,
          '/posts/hello',
        );
        let recorded = events.filter((event) => event.path === '/old');
        assert.strictEqual(recorded.length, 1);
        let [event] = recorded;
        assert.strictEqual(event.hostURL, `http://${siteHost}/`);
        assert.strictEqual(event.requestedURL, `http://${siteHost}/old`);
        assert.strictEqual(event.outcome, 'redirected');
        assert.strictEqual(event.redirectPath, '/posts/hello');
      });
    },
  );

  module('steps past the length cap', function () {
    function step(position: string, filter: unknown): HostRouteTelemetryStep {
      return {
        route: '/:slug',
        position,
        kind: 'field-match',
        outcome: 'miss',
        reason: 'no-results',
        lookup: 'search',
        filter,
        results: 0,
      };
    }

    test('drop steps from the end and stay valid JSON', function (assert) {
      let steps = Array.from({ length: 40 }, (_, index) =>
        step(String(index), { eq: { slug: 'x'.repeat(400) } }),
      );
      let { rendered, truncated } = renderSteps(steps);
      assert.true(truncated);
      assert.true(rendered.length <= 8000, 'within the cap');
      let parsed: HostRouteTelemetryStep[] = JSON.parse(rendered);
      assert.true(parsed.length > 0, 'some steps are kept');
      assert.true(parsed.length < steps.length, 'some steps are dropped');
      assert.deepEqual(
        parsed.map((s) => s.position),
        steps.slice(0, parsed.length).map((s) => s.position),
        'the first steps are kept, in order',
      );
    });

    test('a single step too long on its own loses its filter', function (assert) {
      let { rendered, truncated } = renderSteps([
        step('0', { eq: { slug: 'x'.repeat(9000) } }),
      ]);
      assert.true(truncated);
      let [parsed]: HostRouteTelemetryStep[] = JSON.parse(rendered);
      assert.strictEqual(parsed.position, '0');
      assert.strictEqual(parsed.filter, '(truncated)');
    });

    test('steps within the cap are kept whole', function (assert) {
      let steps = [step('0', { eq: { slug: 'hello' } })];
      let { rendered, truncated } = renderSteps(steps);
      assert.false(truncated);
      assert.deepEqual(JSON.parse(rendered), steps);
    });
  });
});
