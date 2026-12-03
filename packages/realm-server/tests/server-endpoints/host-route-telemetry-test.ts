import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Test, SuperTest } from 'supertest';
import { rri } from '@cardstack/runtime-common';
import type { LooseSingleCardDocument, Realm } from '@cardstack/runtime-common';
import { setupPermissionedRealmCached } from '../helpers/index.ts';
import {
  setHostRouteTelemetrySink,
  type HostRouteTelemetryEvent,
  type HostRouteTelemetryStep,
} from '../../lib/host-route-telemetry.ts';

const realmURL = new URL('http://127.0.0.1:4444/route-telemetry/');
const realmPath = realmURL.pathname;

function card(
  name: string,
  attributes: Record<string, unknown>,
): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module: rri('../site'), name } },
    },
  };
}

function makeSiteFixture(): Record<string, string | LooseSingleCardDocument> {
  return {
    'site.gts': `
      import { CardDef, field, contains } from "@cardstack/base/card-api";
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
    `,
    'Person/sample-person.json': card('Person', { slug: 'sample-person' }),
    'Post/hello.json': card('Post', { slug: 'hello' }),
    'Page/about.json': card('Page', { slug: 'about' }),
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
      let events: HostRouteTelemetryEvent[] = [];

      setupPermissionedRealmCached(hooks, {
        realmURL,
        permissions: { '*': ['read'] },
        fileSystem: makeSiteFixture(),
        onRealmSetup(args) {
          request = args.request;
          testRealm = args.testRealm;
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
    },
  );
});
