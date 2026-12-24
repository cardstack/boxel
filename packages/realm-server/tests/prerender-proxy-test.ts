import QUnit from 'qunit';
const { module, test } = QUnit;
import Koa from 'koa';
import Router from '@koa/router';
import supertest from 'supertest';
import { basename } from 'path';
import {
  query,
  rri,
  VirtualNetwork,
  type DBAdapter,
  type ExecuteOptions,
  type Prerenderer,
} from '@cardstack/runtime-common';
import type { RenderRouteOptions } from '@cardstack/runtime-common';

import {
  prerenderModuleCodec,
  prerenderVisitCodec,
} from '../handlers/handle-prerender-proxy.ts';
import { serve } from '../realm-procedures/http.ts';
import { prerenderModule } from '../realm-procedures/procedures/prerender-module.ts';
import {
  prerenderCard,
  prerenderFileExtract,
  type PrerenderVisitKind,
} from '../realm-procedures/procedures/prerender-visit.ts';
import { jwtMiddleware } from '../middleware/index.ts';
import { createJWT } from '../utils/jwt.ts';
import { realmSecretSeed } from './helpers/index.ts';
import { buildCreateOAuthTabAuth } from '../lib/oauth-tab-token.ts';
import { buildCreatePrerenderAuth } from '../prerender/auth.ts';
import { verifyJWT } from '../jwt.ts';

module(basename(import.meta.filename), function () {
  module('prerender proxy', function () {
    let createPrerenderAuth = buildCreatePrerenderAuth(realmSecretSeed);

    // `rows` answer the permission queries. The account lookup that resolves
    // a `users` grant is answered from `accounts`: the ids that hold a Boxel
    // account, or a function that throws, for a database that can't answer.
    // Each lookup is recorded, so a test can pin that a realm without a
    // `users` grant costs none.
    function makeDbAdapter(
      rows: any[],
      accounts: string[] | (() => never) = [],
    ): DBAdapter & { accountLookups: string[] } {
      let accountLookups: string[] = [];
      return {
        kind: 'pg',
        accountLookups,
        async notify() {},
        isClosed: false,
        async execute(sql: string, opts?: ExecuteOptions) {
          if (/SELECT EXISTS \(SELECT 1 FROM users/i.test(sql)) {
            let user = String(opts?.bind?.[0]);
            accountLookups.push(user);
            let held = typeof accounts === 'function' ? accounts() : accounts;
            return [{ user_exists: held.includes(user) }];
          }
          return rows;
        },
        async close() {},
        async getColumnNames() {
          return [];
        },
        async withFileWriteLocks(_url, _paths, fn) {
          return await fn(() => {});
        },
        async withWriteLock(_url, fn) {
          return await fn(undefined);
        },
        async withUserCostLock(_userId, fn) {
          return await fn();
        },
        async withTransaction(fn) {
          return await fn((expression, coerceTypes) =>
            query(this, expression, coerceTypes),
          );
        },
      };
    }

    // The module check, served from its procedure as the route serves it,
    // over the same database and prerenderer.
    function serverDeps(dbAdapter: DBAdapter, prerenderer?: Prerenderer) {
      return {
        dbAdapter,
        matrixServerName: 'localhost',
        serverURL: 'http://example.test/',
        virtualNetwork: new VirtualNetwork(),
        prerenderer,
        createPrerenderAuth,
        createOAuthTabAuth: buildCreateOAuthTabAuth(realmSecretSeed),
      };
    }

    function moduleCheck(dbAdapter: DBAdapter, prerenderer: Prerenderer) {
      return serve(
        prerenderModule,
        serverDeps(dbAdapter, prerenderer),
        prerenderModuleCodec,
      );
    }

    // The card render or the file extract, as `routes.ts` serves it.
    function visitRoute(
      kind: PrerenderVisitKind,
      dbAdapter: DBAdapter,
      prerenderer?: Prerenderer,
    ) {
      let deps = serverDeps(dbAdapter, prerenderer);
      return kind === 'card'
        ? serve(prerenderCard, deps, prerenderVisitCodec('card'))
        : serve(
            prerenderFileExtract,
            deps,
            prerenderVisitCodec('file-extract'),
          );
    }

    // The three prerender routes, and a URL in `realm` each loads.
    const PRERENDER_ROUTES = ['card', 'file-extract', 'module'] as const;
    type PrerenderRoute = (typeof PRERENDER_ROUTES)[number];

    function prerenderRoute(
      route: PrerenderRoute,
      dbAdapter: DBAdapter,
      prerenderer: Prerenderer,
    ) {
      return route === 'module'
        ? moduleCheck(dbAdapter, prerenderer)
        : visitRoute(route, dbAdapter, prerenderer);
    }

    function urlFor(route: PrerenderRoute, realm: string) {
      return `${realm}${
        { card: 'card', 'file-extract': 'notes.txt', module: 'module.gts' }[
          route
        ]
      }`;
    }

    // A database that answers the realm registry as `registered` says, and
    // every other query from `rows`.
    function withRegistry(rows: any[], registered: boolean) {
      let dbAdapter = makeDbAdapter(rows);
      let answer = dbAdapter.execute.bind(dbAdapter);
      dbAdapter.execute = async (sql: string, opts?: ExecuteOptions) =>
        /FROM realm_registry/i.test(sql)
          ? registered
            ? [{ id: 'registry-id', disk_id: 'disk-id', kind: 'source' }]
            : []
          : await answer(sql, opts);
      return dbAdapter;
    }

    function makePrerenderer() {
      let renderCalls: Array<{
        kind: 'module' | 'visit' | 'command';
        args: {
          affinityType?: 'realm' | 'user';
          affinityValue?: string;
          realm?: string;
          userId?: string;
          url?: string;
          auth: string;
          command?: string;
          commandInput?: Record<string, unknown> | null;
          renderOptions?: RenderRouteOptions;
        };
      }> = [];

      let prerenderer: Prerenderer = {
        async prerenderModule(args) {
          renderCalls.push({ kind: 'module', args });
          return {
            id: args.url,
            status: 'ready',
            nonce: 'nonce',
            isShimmed: false,
            lastModified: Date.now(),
            createdAt: Date.now(),
            deps: [],
            definitions: {},
          };
        },
        async prerenderVisit(args) {
          renderCalls.push({ kind: 'visit', args });
          let response: any = {};
          if (args.renderOptions?.cardRender) {
            response.card = {
              serialized: null,
              searchDoc: { url: args.url, cardTitle: 'through proxy' },
              displayNames: ['Proxy Card'],
              deps: [],
              types: [],
              isolatedHTML: `<div>${args.url}</div>`,
              headHTML: null,
              atomHTML: null,
              embeddedHTML: {},
              fittedHTML: {},
              iconHTML: null,
              markdown: null,
            };
          }
          if (args.renderOptions?.fileExtract) {
            response.fileExtract = {
              id: args.url,
              nonce: 'nonce',
              status: 'ready',
              searchDoc: { url: args.url, title: 'through proxy' },
              deps: [],
            };
          }
          if (args.renderOptions?.fileRender) {
            response.fileRender = {
              isolatedHTML: null,
              headHTML: null,
              atomHTML: null,
              embeddedHTML: null,
              fittedHTML: null,
              iconHTML: null,
              markdown: null,
            };
          }
          return response;
        },
        async runCommand(args) {
          renderCalls.push({ kind: 'command', args });
          return {
            status: 'ready',
            cardResultString: null,
          };
        },
      };

      return { prerenderer, renderCalls };
    }

    test('proxies prerender requests to the configured prerenderer', async function (assert) {
      let { prerenderer, renderCalls } = makePrerenderer();
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: true,
          realm_owner: false,
        },
      ]);
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_prerender-card',
        jwtMiddleware(realmSecretSeed, dbAdapter),
        visitRoute('card', dbAdapter, prerenderer),
      );
      app.use(router.routes());

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let cardURL = 'http://example/card';
      let realm = 'http://example/';
      let payload = {
        data: {
          attributes: { realm, url: cardURL },
        },
      };

      let response = await supertest(app.callback())
        .post('/_prerender-card')
        .set('Authorization', `Bearer ${token}`)
        .send(payload)
        .expect(201);

      assert.deepEqual(
        response.body,
        {
          data: {
            type: 'prerender-result',
            id: cardURL,
            attributes: {
              serialized: null,
              searchDoc: { url: cardURL, cardTitle: 'through proxy' },
              displayNames: ['Proxy Card'],
              deps: [],
              types: [],
              isolatedHTML: `<div>${cardURL}</div>`,
              headHTML: null,
              atomHTML: null,
              embeddedHTML: {},
              fittedHTML: {},
              iconHTML: null,
              markdown: null,
            },
          },
        },
        'returns prerender response body',
      );
      assert.deepEqual(renderCalls.length, 1, 'invokes prerenderer once');
      assert.strictEqual(renderCalls[0]?.kind, 'visit');
      assert.deepEqual(
        renderCalls[0]?.args,
        {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: cardURL,
          auth: renderCalls[0]?.args.auth,
          renderOptions: { cardRender: true, loaderEpoch: '0' },
        },
        'forwards request to prerenderer with derived realm and url',
      );
      let sessions = JSON.parse(renderCalls[0]!.args.auth);
      let tokenClaims = verifyJWT(sessions[realm], realmSecretSeed);
      assert.strictEqual(
        tokenClaims.user,
        '@someone:localhost',
        'includes user in prerender auth',
      );
      assert.deepEqual(
        tokenClaims.permissions,
        ['read', 'write'],
        'encodes permissions in prerender auth',
      );
      assert.strictEqual(
        tokenClaims.realm,
        realm,
        'encodes realm in prerender auth',
      );
    });

    test('returns an error when no upstream is configured', async function (assert) {
      let realm = 'http://example.test/';
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: false,
          realm_owner: false,
        },
      ]);
      let app = new Koa();
      let router = new Router();
      for (let kind of ['card', 'file-extract'] as const) {
        router.post(
          `/_prerender-${kind}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          visitRoute(kind, dbAdapter, undefined),
        );
      }
      app.use(router.routes());

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      for (let kind of ['card', 'file-extract'] as const) {
        let res = await supertest(app.callback())
          .post(`/_prerender-${kind}`)
          .set('Authorization', `Bearer ${token}`)
          .send({ data: { attributes: { realm, url: urlFor(kind, realm) } } })
          .expect(500);

        assert.ok(
          res.text.includes('Prerender proxy is not configured'),
          `${kind}: returns a useful error message when upstream is missing`,
        );
      }
    });

    test('returns unauthorized when no token is provided', async function (assert) {
      let { prerenderer } = makePrerenderer();
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_prerender-card',
        jwtMiddleware(realmSecretSeed, makeDbAdapter([])),
        visitRoute('card', makeDbAdapter([]), prerenderer),
      );
      app.use(router.routes());

      let res = await supertest(app.callback())
        .post('/_prerender-card')
        .send({
          data: {
            attributes: {
              realm: 'http://localhost:4201/base/',
              url: 'http://localhost:4201/base/some-card',
            },
          },
        })
        .expect(401);

      assert.deepEqual(
        res.body.errors,
        ['Missing Authorization header'],
        'responds with unauthorized error when no auth token is present',
      );
    });

    test('returns forbidden when user has no realm permissions', async function (assert) {
      let { prerenderer, renderCalls } = makePrerenderer();
      // A realm this server holds, with no permission rows.
      let dbAdapter = withRegistry([], true);
      let realm = 'http://localhost:4201/base/';
      let app = new Koa();
      let router = new Router();
      for (let kind of ['card', 'file-extract'] as const) {
        router.post(
          `/_prerender-${kind}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          visitRoute(kind, dbAdapter, prerenderer),
        );
      }
      app.use(router.routes());

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      for (let kind of ['card', 'file-extract'] as const) {
        let res = await supertest(app.callback())
          .post(`/_prerender-${kind}`)
          .set('Authorization', `Bearer ${token}`)
          .send({
            data: { attributes: { realm, url: urlFor(kind, realm) } },
          });

        assert.strictEqual(
          res.status,
          403,
          `${kind}: forbidden when user lacks permissions`,
        );
        assert.true(
          res.text.includes(
            `@someone:localhost does not have permissions in ${realm}`,
          ),
          res.text,
        );
      }
      assert.deepEqual(renderCalls, [], 'does not call prerenderer');
    });

    test('proxies to prerender server card, file extract and module endpoints', async function (assert) {
      let { prerenderer, renderCalls } = makePrerenderer();
      let realm = 'http://example.test/';
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: true,
          realm_owner: false,
        },
      ]);
      let app = new Koa();
      let router = new Router();
      for (let route of PRERENDER_ROUTES) {
        router.post(
          `/_prerender-${route}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          prerenderRoute(route, dbAdapter, prerenderer),
        );
      }
      app.use(router.routes());

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let post = async (route: PrerenderRoute) =>
        await supertest(app.callback())
          .post(`/_prerender-${route}`)
          .set('Authorization', `Bearer ${token}`)
          .send({
            data: { attributes: { realm, url: urlFor(route, realm) } },
          })
          .expect(201);

      let cardUrl = urlFor('card', realm);
      let cardResponse = await post('card');
      assert.strictEqual(cardResponse.body.data.type, 'prerender-result');
      assert.strictEqual(cardResponse.body.data.id, cardUrl);
      assert.deepEqual(cardResponse.body.data.attributes.displayNames, [
        'Proxy Card',
      ]);

      let fileUrl = urlFor('file-extract', realm);
      let fileResponse = await post('file-extract');
      assert.strictEqual(
        fileResponse.body.data.type,
        'prerender-file-extract-result',
      );
      assert.strictEqual(fileResponse.body.data.id, fileUrl);
      assert.deepEqual(fileResponse.body.data.attributes, {
        id: fileUrl,
        nonce: 'nonce',
        status: 'ready',
        searchDoc: { url: fileUrl, title: 'through proxy' },
        deps: [],
      });

      let moduleUrl = urlFor('module', realm);
      let moduleResponse = await post('module');
      assert.strictEqual(
        moduleResponse.body.data.type,
        'prerender-module-result',
      );
      assert.strictEqual(moduleResponse.body.data.id, moduleUrl);
      assert.strictEqual(moduleResponse.body.data.attributes.status, 'ready');

      assert.deepEqual(
        renderCalls.map(({ kind, args }) => {
          let sessions = JSON.parse(args.auth);
          let claims = verifyJWT(sessions[realm], realmSecretSeed);
          return {
            kind,
            realm: args.realm,
            url: args.url,
            passes: {
              cardRender: args.renderOptions?.cardRender,
              fileExtract: args.renderOptions?.fileExtract,
            },
            permissions: { [claims.realm]: claims.permissions },
            userId: claims.user,
          };
        }),
        [
          {
            kind: 'visit',
            realm,
            url: cardUrl,
            passes: { cardRender: true, fileExtract: undefined },
            permissions: { [realm]: ['read', 'write'] },
            userId: '@someone:localhost',
          },
          {
            kind: 'visit',
            realm,
            url: fileUrl,
            passes: { cardRender: undefined, fileExtract: true },
            permissions: { [realm]: ['read', 'write'] },
            userId: '@someone:localhost',
          },
          {
            kind: 'module',
            realm,
            url: moduleUrl,
            passes: { cardRender: undefined, fileExtract: undefined },
            permissions: { [realm]: ['read', 'write'] },
            userId: '@someone:localhost',
          },
        ],
        'forwards requests to prerenderer with derived auth info',
      );
    });

    test('reads the realm before Clear and the URL only after it', async function (assert) {
      let realm = 'http://example.test/';
      async function check(
        route: PrerenderRoute,
        dbAdapter: DBAdapter,
        attributes: object,
      ) {
        let { prerenderer, renderCalls } = makePrerenderer();
        let app = new Koa();
        let router = new Router();
        router.post(
          `/_prerender-${route}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          prerenderRoute(route, dbAdapter, prerenderer),
        );
        app.use(router.routes());
        let token = createJWT(
          { user: '@someone:localhost', sessionRoom: '!room:localhost' },
          realmSecretSeed,
        );
        let response = await supertest(app.callback())
          .post(`/_prerender-${route}`)
          .set('Authorization', `Bearer ${token}`)
          .send({ data: { attributes } });
        return { status: response.status, text: response.text, renderCalls };
      }
      let reader = [
        {
          username: '@someone:localhost',
          read: true,
          write: false,
          realm_owner: false,
        },
      ];

      for (let route of PRERENDER_ROUTES) {
        let unregistered = await check(route, withRegistry(reader, false), {
          realm,
          url: urlFor(route, realm),
        });
        assert.strictEqual(
          unregistered.status,
          404,
          `${route}: a realm not held here`,
        );
        assert.true(
          unregistered.text.includes(`Realm not found: ${realm}`),
          unregistered.text,
        );

        let stranger = await check(route, withRegistry([], true), { realm });
        assert.strictEqual(
          stranger.status,
          403,
          `${route}: a caller with no permission is refused before the URL is read`,
        );

        let noURL = await check(route, withRegistry(reader, true), { realm });
        assert.strictEqual(
          noURL.status,
          400,
          `${route}: a reader without a URL`,
        );
        assert.true(
          noURL.text.includes('Missing url in attributes'),
          noURL.text,
        );

        assert.deepEqual(
          [unregistered, stranger, noURL].flatMap((r) => r.renderCalls),
          [],
          `${route}: nothing renders`,
        );
      }
    });

    test('refuses a URL that is not one of the target realm’s', async function (assert) {
      let realm = 'http://example.test/';
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: false,
          realm_owner: false,
        },
      ]);
      let { prerenderer, renderCalls } = makePrerenderer();
      let app = new Koa();
      let router = new Router();
      for (let route of PRERENDER_ROUTES) {
        router.post(
          `/_prerender-${route}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          prerenderRoute(route, dbAdapter, prerenderer),
        );
      }
      app.use(router.routes());
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      async function check(route: PrerenderRoute, url: unknown) {
        return await supertest(app.callback())
          .post(`/_prerender-${route}`)
          .set('Authorization', `Bearer ${token}`)
          .send({ data: { attributes: { realm, url } } });
      }

      for (let route of PRERENDER_ROUTES) {
        for (let url of [[`${realm}module.gts`], 42]) {
          let notAString = await check(route, url);
          assert.strictEqual(
            notAString.status,
            400,
            `${route}: a url of ${JSON.stringify(url)} is not a string`,
          );
          assert.true(
            notAString.text.includes('url must be a string'),
            notAString.text,
          );
        }

        let notAURL = await check(route, 'module.gts');
        assert.strictEqual(
          notAURL.status,
          400,
          `${route}: a url that is not a URL`,
        );
        assert.true(
          notAURL.text.includes('Invalid url: module.gts is not a URL'),
          notAURL.text,
        );

        for (let url of [
          'http://elsewhere.test/module.gts',
          'http://example.test.elsewhere/module.gts',
        ]) {
          let outside = await check(route, url);
          assert.strictEqual(
            outside.status,
            400,
            `${route}: ${url} is outside the realm`,
          );
          assert.true(
            outside.text.includes(`${url} is not in realm ${realm}`),
            outside.text,
          );
        }
      }

      assert.deepEqual(renderCalls, [], 'nothing renders');
    });

    test('answers a prerenderer that fails as the procedure’s failure', async function (assert) {
      let realm = 'http://example.test/';
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: false,
          realm_owner: false,
        },
      ]);
      let { prerenderer } = makePrerenderer();
      prerenderer.prerenderModule = async () => {
        throw new Error('prerender server unreachable');
      };
      prerenderer.prerenderVisit = async () => {
        throw new Error('prerender server unreachable');
      };
      // A visit that comes back without the pass it was asked for: a page
      // the prerenderer couldn't use.
      let { prerenderer: unusable } = makePrerenderer();
      unusable.prerenderVisit = async () => ({
        pageUnusableError: {
          type: 'instance-error',
          error: { message: 'the page was unusable', status: 500 },
        } as any,
      });
      let app = new Koa();
      let router = new Router();
      for (let route of PRERENDER_ROUTES) {
        router.post(
          `/_prerender-${route}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          prerenderRoute(route, dbAdapter, prerenderer),
        );
      }
      for (let kind of ['card', 'file-extract'] as const) {
        router.post(
          `/_unusable-${kind}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          visitRoute(kind, dbAdapter, unusable),
        );
      }
      app.use(router.routes());
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let answers = {
        card: 'The card could not be rendered. Try again.',
        'file-extract': 'The file could not be extracted. Try again.',
        module: 'The module could not be checked. Try again.',
      };
      let cases: [string, PrerenderRoute][] = [
        ...PRERENDER_ROUTES.map(
          (route) =>
            [`/_prerender-${route}`, route] as [string, PrerenderRoute],
        ),
        ['/_unusable-card', 'card'],
        ['/_unusable-file-extract', 'file-extract'],
      ];

      for (let [path, route] of cases) {
        let response = await supertest(app.callback())
          .post(path)
          .set('Authorization', `Bearer ${token}`)
          .send({ data: { attributes: { realm, url: urlFor(route, realm) } } });

        assert.strictEqual(response.status, 503, path);
        assert.true(response.text.includes(answers[route]), response.text);
        assert.false(
          /unreachable|unusable/.test(response.text),
          `${path}: the cause stays out of the answer`,
        );
      }
    });

    test('passes on only the render options a caller may set', async function (assert) {
      let { prerenderer, renderCalls } = makePrerenderer();
      let realm = 'http://example.test/';
      // The stub answers every query with these rows, so the one row serves
      // both the permissions lookup and the realm's loader epoch.
      let dbAdapter = makeDbAdapter([
        {
          username: '@someone:localhost',
          read: true,
          write: true,
          realm_owner: false,
          loader_epoch: 'realm-epoch',
        },
      ]);
      let app = new Koa();
      let router = new Router();
      for (let kind of ['card', 'file-extract'] as const) {
        router.post(
          `/_prerender-${kind}`,
          jwtMiddleware(realmSecretSeed, dbAdapter),
          visitRoute(kind, dbAdapter, prerenderer),
        );
      }
      router.post(
        '/_prerender-module',
        jwtMiddleware(realmSecretSeed, dbAdapter),
        moduleCheck(dbAdapter, prerenderer),
      );
      app.use(router.routes());

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let fileHints = {
        fileDefCodeRef: { module: rri(`${realm}notes-def`), name: 'NotesDef' },
        fileContentHash: 'content-hash',
        fileContentSize: 12,
        fileLastModified: 1700000000,
        fileCreatedAt: 1690000000,
      };
      // Every option the prerenderer owns, and the file hints.
      let callerOptions = {
        clearCache: true,
        resetStore: true,
        loaderEpoch: 'caller-epoch',
        cardRender: true,
        fileExtract: true,
        fileRender: true,
        prerenderDefaultIndex: true,
        ...fileHints,
      };
      let send = async (route: PrerenderRoute, renderOptions: object) =>
        await supertest(app.callback())
          .post(`/_prerender-${route}`)
          .set('Authorization', `Bearer ${token}`)
          .send({
            data: {
              attributes: { realm, url: urlFor(route, realm), renderOptions },
            },
          })
          .expect(201);
      for (let route of PRERENDER_ROUTES) {
        await send(route, callerOptions);
      }
      // File hints of the wrong type.
      await send('file-extract', {
        fileDefCodeRef: 'NotesDef',
        fileContentHash: 5,
        fileContentSize: '12',
      });
      await send('file-extract', {
        fileDefCodeRef: { module: 5, name: 'NotesDef' },
      });

      assert.deepEqual(
        renderCalls.map(({ args }) => args.renderOptions),
        [
          { cardRender: true, loaderEpoch: 'realm-epoch' },
          { ...fileHints, fileExtract: true, loaderEpoch: 'realm-epoch' },
          { loaderEpoch: 'realm-epoch' },
          { fileExtract: true, loaderEpoch: 'realm-epoch' },
          { fileExtract: true, loaderEpoch: 'realm-epoch' },
        ],
        "each route sends its own pass and the realm's loader epoch, and only the file extract keeps the caller's file hints",
      );
    });

    // The realm verifies a session token by comparing its permissions claim
    // against the union of the realm's `users` and `*` grants with the
    // caller's own row, and rejects any difference as a PermissionMismatch.
    // These cover the mint side of that contract, on every route that mints:
    // each mints from what Clear read.
    async function mintPrerender(
      route: PrerenderRoute,
      rows: any[],
      user: string,
      realm: string,
      accounts: string[] | (() => never) = [],
    ): Promise<{
      status: number;
      text: string;
      permissions?: string[];
      accountLookups: string[];
      // How many times the prerenderer was called.
      renders: number;
    }> {
      let { prerenderer, renderCalls } = makePrerenderer();
      let dbAdapter = makeDbAdapter(rows, accounts);
      let { accountLookups } = dbAdapter;
      let app = new Koa();
      let router = new Router();
      router.post(
        `/_prerender-${route}`,
        jwtMiddleware(realmSecretSeed, dbAdapter),
        prerenderRoute(route, dbAdapter, prerenderer),
      );
      app.use(router.routes());

      let token = createJWT(
        { user, sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let url = urlFor(route, realm);
      let response = await supertest(app.callback())
        .post(`/_prerender-${route}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ data: { attributes: { realm, url } } });
      let { status, text } = response;
      if (status !== 201) {
        return { status, text, accountLookups, renders: renderCalls.length };
      }
      let sessions = JSON.parse(renderCalls[0]!.args.auth);
      // Sorted because the claim is compared as a set — `Realm#decide`
      // sorts both sides before matching.
      let permissions = verifyJWT(
        sessions[realm],
        realmSecretSeed,
      ).permissions?.sort();
      return {
        status,
        text,
        permissions,
        accountLookups,
        renders: renderCalls.length,
      };
    }

    const USERS_GRANT_ROWS = [
      { username: 'users', read: true, write: false, realm_owner: false },
      {
        username: '@someone:localhost',
        read: false,
        write: true,
        realm_owner: false,
      },
    ];

    test('mints the union of the wildcard grant and the caller row', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let { permissions, accountLookups } = await mintPrerender(
          route,
          [
            { username: '*', read: true, write: false, realm_owner: false },
            {
              username: '@someone:localhost',
              read: false,
              write: true,
              realm_owner: false,
            },
          ],
          '@someone:localhost',
          realm,
        );

        assert.deepEqual(
          permissions,
          ['read', 'write'],
          `${route}: wildcard read is unioned with the row's write`,
        );
        assert.deepEqual(
          accountLookups,
          [],
          `${route}: a realm with no users grant costs no account lookup`,
        );
      }
    });

    test('mints the wildcard grant for a caller with no row of their own', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let { permissions } = await mintPrerender(
          route,
          [{ username: '*', read: true, write: false, realm_owner: false }],
          '@nobody:localhost',
          realm,
        );

        assert.deepEqual(
          permissions,
          ['read'],
          `${route}: a public realm is reachable without an explicit grant`,
        );
      }
    });

    test('mints the union of the users grant and the caller row for a caller with a Boxel account', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let { permissions, accountLookups } = await mintPrerender(
          route,
          USERS_GRANT_ROWS,
          '@someone:localhost',
          realm,
          ['@someone:localhost'],
        );

        assert.deepEqual(
          permissions,
          ['read', 'write'],
          `${route}: the users grant is unioned with the row's write`,
        );
        assert.deepEqual(
          accountLookups,
          ['@someone:localhost'],
          `${route}: resolves the users grant against the users table once`,
        );
      }
    });

    // Without the `users` grant the caller holds only `write`. Every route is
    // a read, so Clear refuses a caller without `read` before anything is
    // minted: a session holding only `write` couldn't read what the tab was
    // sent to load anyway.
    test('withholds the users grant from a caller with no Boxel account', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let result = await mintPrerender(
          route,
          USERS_GRANT_ROWS,
          '@someone:localhost',
          realm,
          [],
        );
        assert.strictEqual(
          result.status,
          403,
          `${route}: refused without read`,
        );
        assert.strictEqual(
          result.renders,
          0,
          `${route}: mints nothing and renders nothing`,
        );
      }
    });

    // A lookup that fails is not evidence the account is absent. Reading it
    // that way would drop the `users` grant and mint a token the realm rejects
    // for its whole lifetime, so the request fails instead.
    test('fails the request when the account lookup fails', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let result = await mintPrerender(
          route,
          USERS_GRANT_ROWS,
          '@someone:localhost',
          realm,
          () => {
            throw new Error('database unavailable');
          },
        );

        assert.strictEqual(
          result.status,
          503,
          `${route}: answers with an error rather than a token missing the users grant`,
        );
        assert.true(
          result.text.includes('This request could not be checked. Try again.'),
          result.text,
        );
        assert.strictEqual(
          result.renders,
          0,
          `${route}: mints nothing and renders nothing`,
        );
      }
    });

    test('mints the caller row verbatim when the realm has no shared grants', async function (assert) {
      let realm = 'http://example.test/';
      for (let route of PRERENDER_ROUTES) {
        let { permissions } = await mintPrerender(
          route,
          [
            {
              username: '@someone:localhost',
              read: true,
              write: true,
              realm_owner: false,
            },
          ],
          '@someone:localhost',
          realm,
        );

        assert.deepEqual(
          permissions,
          ['read', 'write'],
          `${route}: the union of a lone row is the row itself`,
        );
      }
    });
  });
});
