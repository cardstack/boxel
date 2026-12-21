import QUnit from 'qunit';
const { module, test } = QUnit;
import Koa from 'koa';
import Router from '@koa/router';
import supertest from 'supertest';
import { basename } from 'path';
import {
  Deferred,
  asExpressions,
  captureSpecHash,
  insert,
  insertPermissions,
  oauthCaptureReader,
  param,
  putMedia,
  REALM_AUTHORITY_RENDER,
  query,
  setCapturePerfSink,
} from '@cardstack/runtime-common';
import {
  chooseCaptureCoalesceDecision,
  estimateCaptureQueueWait,
  CAPTURE_JOB_TIMEOUT_SEC,
} from '@cardstack/runtime-common/jobs/capture';
import type {
  DBAdapter,
  QueuePublisher,
  QueuePublishArgs,
  Job,
  PgPrimitive,
  CapturePerfEvent,
  CapturePrerenderResponse,
  CaptureRequestPerfEvent,
} from '@cardstack/runtime-common';
import type { QueueJobSpec } from '@cardstack/runtime-common/queue';
import type { PgAdapter } from '@cardstack/postgres';

import type { CreateRoutesArgs } from '../routes.ts';
import { jwtMiddleware, setRequester } from '../middleware/index.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import type { OAuthCaller } from '../lib/oauth-provider/lookup.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../lib/oauth-provider/registry.ts';
import { captureRoute, registerServedRealm } from './helpers/capture-route.ts';
import { createJWT } from '../utils/jwt.ts';
import { FakeMediaCacheAdapter } from './helpers/fake-media-cache-adapter.ts';
import { realmSecretSeed, setupDB } from './helpers/index.ts';

module(basename(import.meta.filename), function () {
  module('/_capture endpoint', function () {
    function makeDbAdapter(): DBAdapter {
      return {
        kind: 'pg',
        async notify() {},
        isClosed: false,
        // Every realm these requests name is registered here, and anyone may
        // read it, so the realm server's Clear admits every caller: these
        // tests are about what the capture does once it is admitted.
        async execute(sql: string) {
          if (sql.includes('FROM realm_registry')) {
            return [{ id: '1', disk_id: 'example', kind: 'source' }];
          }
          if (sql.includes('FROM realm_user_permissions')) {
            return [
              { username: '*', read: true, write: false, realm_owner: false },
            ];
          }
          return [];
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

    function makeQueue(result: PgPrimitive | (() => PgPrimitive)): {
      queue: QueuePublisher;
      published: Array<QueuePublishArgs<unknown>>;
    } {
      let published: Array<QueuePublishArgs<unknown>> = [];
      let nextId = 1;
      let queue: QueuePublisher = {
        async publish<TResult = PgPrimitive>(
          args: QueuePublishArgs<TResult>,
        ): Promise<Job<TResult>> {
          published.push(args as QueuePublishArgs<unknown>);
          let notifier = new Deferred<TResult>();
          let resolved = typeof result === 'function' ? result() : result;
          notifier.fulfill(resolved as unknown as TResult);
          // Job is a class with private constructor symbols only used as a
          // shape — rely on its public surface (id + done getter).
          return {
            id: nextId++,
            get done() {
              return notifier.promise;
            },
          } as Job<TResult>;
        },
        async destroy() {},
      };
      return { queue, published };
    }

    function buildArgs(
      dbAdapter: DBAdapter,
      queue: QueuePublisher,
    ): CreateRoutesArgs {
      // The capture handler only reads dbAdapter + queue from
      // CreateRoutesArgs, so we cast a minimal shape rather than spinning up
      // the full realm server.
      return {
        dbAdapter,
        queue,
      } as unknown as CreateRoutesArgs;
    }

    // The Boxel API's resource, whose scopes set an OAuth caller's ceiling.
    const BOXEL_API = boxelApiResource(
      buildRegistry('http://localhost:4201/'),
      'http://localhost:4201/',
    );

    // What the Boxel API's controller leaves for a route it admits: the
    // caller its token names, and the requester built from it.
    async function admittedByBoxelApi(ctxt: Koa.Context, next: Koa.Next) {
      let caller: OAuthCaller = {
        user: '@someone:localhost',
        userId: '1',
        grantId: 'grant-1',
        clientId: 'boxel-cli',
        scopes: ['boxel:read'],
        grantCreatedAt: 0,
      };
      ctxt.state.oauthCaller = caller;
      setRequester(ctxt, requesterFromOAuthCaller(caller, BOXEL_API));
      await next();
    }

    function buildApp(args: CreateRoutesArgs) {
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_capture',
        jwtMiddleware(realmSecretSeed, args.dbAdapter),
        captureRoute(args),
      );
      app.use(router.routes());
      return app;
    }

    test('enqueues a capture job and forwards the result', async function (assert) {
      let dbAdapter = makeDbAdapter();
      let stubResult: CapturePrerenderResponse = {
        status: 'ready',
        base64: 'iVBORw0KGgo=',
        width: 800,
        height: 600,
        contentType: 'image/png',
      };
      let { queue, published } = makeQueue(
        stubResult as unknown as PgPrimitive,
      );
      let app = buildApp(buildArgs(dbAdapter, queue));

      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/fadhlan`;

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: { realmURL, cardId, format: 'isolated' },
          },
        })
        .expect(201);

      assert.deepEqual(
        response.body,
        {
          data: {
            type: 'capture-result',
            attributes: stubResult,
          },
        },
        'returns the capture-result envelope from the job',
      );
      assert.strictEqual(published.length, 1, 'published exactly one job');
      assert.strictEqual(published[0]?.jobType, 'capture');
      assert.strictEqual(published[0]?.concurrencyGroup, `capture:${realmURL}`);
      assert.deepEqual(published[0]?.args, {
        realmURL,
        realmUsername: '@someone:localhost',
        runAs: '@someone:localhost',
        cardId,
        sourceKind: 'card',
        format: 'isolated',
        captureSpec: null,
        // The POST surface returns the capture in its response body rather
        // than recording it in the MediaCache ledger.
        persist: null,
        surface: 'post',
        // No x-boxel-logging-correlation-id on this request; the surface
        // still records the field so the capture's telemetry is explicit
        // about the absence.
        loggingCorrelationId: null,
        oauth: null,
      });
    });

    // An OAuth app's capture (ADR 021 §1.5) renders with tab tokens its grant
    // bounds, so it is published as a job only a worker that mints them
    // claims, under a reader of its own, and is answered with its bytes: its
    // served URL is one the app's token can't fetch.
    test('publishes an OAuth app’s capture under its own job type and reader', async function (assert) {
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
        base64: 'iVBORw0KGgo=',
        width: 800,
        height: 600,
        contentType: 'image/png',
      } as unknown as PgPrimitive);
      let args = buildArgs(dbAdapter, queue);
      let app = new Koa();
      let router = new Router();
      router.post('/_capture', admittedByBoxelApi, captureRoute(args));
      app.use(router.routes());
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/example-card`;

      let response = await supertest(app.callback())
        .post('/_capture')
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId,
              format: 'isolated',
              includeBase64: false,
            },
          },
        })
        .expect(201);

      assert.strictEqual(published.length, 1, 'published exactly one job');
      assert.strictEqual(published[0]?.jobType, 'capture-oauth');
      let jobArgs = published[0]?.args as Record<string, unknown>;
      assert.strictEqual(
        jobArgs.runAs,
        oauthCaptureReader('@someone:localhost'),
      );
      // No Boxel API is wired in here, so the job names no resource, which
      // its tab tokens read as the Boxel API.
      assert.deepEqual(jobArgs.oauth, {
        user: '@someone:localhost',
        grantId: 'grant-1',
        resource: null,
        scopes: ['boxel:read'],
      });
      assert.strictEqual(
        response.body.data.attributes.base64,
        'iVBORw0KGgo=',
        'the bytes are answered even when not asked for',
      );
      for (let entry of response.body.data.attributes.captures ?? []) {
        assert.strictEqual(entry.url, null, 'no served URL is answered');
      }
    });

    test('an OAuth app’s capture job names the Boxel API, whose controller admitted it', async function (assert) {
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
        base64: 'iVBORw0KGgo=',
        width: 800,
        height: 600,
        contentType: 'image/png',
      } as unknown as PgPrimitive);
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_capture',
        admittedByBoxelApi,
        captureRoute({
          ...buildArgs(dbAdapter, queue),
          oauthResource: {
            id: 'http://example.test',
            scopes: BOXEL_API.scopes,
            challenge: () => 'Bearer',
          },
        }),
      );
      app.use(router.routes());
      let realmURL = 'http://example.test/';

      await supertest(app.callback())
        .post('/_capture')
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId: `${realmURL}Person/example-card`,
              format: 'isolated',
            },
          },
        })
        .expect(201);

      let jobArgs = published[0]?.args as Record<string, unknown>;
      assert.strictEqual(
        (jobArgs.oauth as { resource?: unknown } | null)?.resource,
        'http://example.test',
      );
    });

    test('threads a valid captureSpec into the enqueued job', async function (assert) {
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/fadhlan`;
      let captureSpec = {
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 2,
        clip: { x: 0, y: 0, width: 400, height: 300 },
      };

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: { realmURL, cardId, format: 'isolated', captureSpec },
          },
        })
        .expect(201);

      assert.strictEqual(published.length, 1, 'published exactly one job');
      assert.deepEqual(
        (published[0]?.args as Record<string, unknown>)?.captureSpec,
        captureSpec,
        'captureSpec forwarded verbatim into the job args',
      );
    });

    test('a default-valued captureSpec normalizes to null', async function (assert) {
      // `{ fullPage: false, deviceScaleFactor: 1 }` means the same capture
      // as no spec at all; eliding the defaults keeps it classified as
      // canonical (ledger fast path, persistence, served URL).
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/fadhlan`;

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId,
              format: 'isolated',
              captureSpec: { fullPage: false, deviceScaleFactor: 1 },
            },
          },
        })
        .expect(201);

      assert.strictEqual(published.length, 1, 'published exactly one job');
      assert.strictEqual(
        (published[0]?.args as Record<string, unknown>)?.captureSpec,
        null,
        'default-valued spec reaches the job as null',
      );
    });

    test('normalizes a batch captureSpec, folding singular defaults into entries', async function (assert) {
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/fadhlan`;

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId,
              format: 'isolated',
              captureSpec: {
                // Singular fields act as batch-wide defaults.
                deviceScaleFactor: 2,
                captures: [
                  { name: 'wide', viewport: { width: 1280, height: 800 } },
                  {
                    name: 'thumb',
                    clip: { x: 0, y: 0, width: 200, height: 200 },
                  },
                ],
              },
            },
          },
        })
        .expect(201);

      let forwarded = (published[0]?.args as Record<string, unknown>)
        ?.captureSpec as { captures?: unknown[] };
      assert.deepEqual(
        forwarded,
        {
          captures: [
            {
              name: 'wide',
              viewport: { width: 1280, height: 800 },
              deviceScaleFactor: 2,
            },
            {
              name: 'thumb',
              deviceScaleFactor: 2,
              clip: { x: 0, y: 0, width: 200, height: 200 },
            },
          ],
        },
        'entries fold in the singular deviceScaleFactor default and keep their own overrides',
      );
    });

    test('an entry override back to an engine default elides after the merge', async function (assert) {
      // `deviceScaleFactor: 1` on the entry must beat the batch-wide 2, and
      // 1 is the engine default, so the merged entry carries no scale at all.
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';
      let cardId = `${realmURL}Person/fadhlan`;

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId,
              format: 'isolated',
              captureSpec: {
                deviceScaleFactor: 2,
                captures: [{ name: 'flat', deviceScaleFactor: 1 }],
              },
            },
          },
        })
        .expect(201);

      assert.deepEqual(
        (published[0]?.args as Record<string, unknown>)?.captureSpec,
        { captures: [{ name: 'flat' }] },
        'the explicit 1x wins over the batch default and elides',
      );
    });

    test('an entry can unset a batch-wide clip with clip: null', async function (assert) {
      // Object-valued fields have no scalar "back to default" spelling, so
      // without `clip: null` a batch that declares a batch-wide clip could have
      // no fullPage entry — the inherited clip would collide with fullPage. The
      // unset drops the clip for that entry while the others still inherit it.
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId: `${realmURL}Person/fadhlan`,
              format: 'isolated',
              captureSpec: {
                clip: { x: 0, y: 0, width: 200, height: 150 },
                captures: [
                  { name: 'full', fullPage: true, clip: null },
                  { name: 'thumb' },
                ],
              },
            },
          },
        })
        .expect(201);

      assert.deepEqual(
        (published[0]?.args as Record<string, unknown>)?.captureSpec,
        {
          captures: [
            { name: 'full', fullPage: true },
            { name: 'thumb', clip: { x: 0, y: 0, width: 200, height: 150 } },
          ],
        },
        'the null entry drops the batch-wide clip; the bare entry inherits it',
      );
    });

    test('includeBase64: false strips capture-entry bytes on the capture-only path', async function (assert) {
      // A capture-only response's `captures` come straight from the engine
      // with per-entry base64; the canonical path rebuilds captures[0]
      // itself, so only this path exercises the entry-level strip.
      let dbAdapter = makeDbAdapter();
      let { queue } = makeQueue({
        status: 'ready',
        base64: 'iVBORw0KGgo=',
        width: 1280,
        height: 720,
        contentType: 'image/png',
        captures: [
          {
            name: 'wide',
            base64: 'iVBORw0KGgo=',
            width: 1280,
            height: 720,
            deviceScaleFactor: 1,
          },
          {
            name: 'thumb',
            base64: 'iVBORw0KGgo=',
            width: 200,
            height: 150,
            deviceScaleFactor: 1,
          },
        ],
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId: `${realmURL}Person/fadhlan`,
              format: 'isolated',
              includeBase64: false,
              captureSpec: {
                captures: [
                  { name: 'wide', viewport: { width: 1280, height: 720 } },
                  {
                    name: 'thumb',
                    clip: { x: 0, y: 0, width: 200, height: 150 },
                  },
                ],
              },
            },
          },
        })
        .expect(201);

      let attrs = response.body.data.attributes;
      assert.false('base64' in attrs, 'no top-level base64');
      assert.strictEqual(attrs.captures.length, 2, 'both entries returned');
      assert.true(
        attrs.captures.every(
          (capture: Record<string, unknown>) => !('base64' in capture),
        ),
        'no per-entry base64',
      );
      assert.deepEqual(
        attrs.captures.map((capture: { name: string }) => capture.name),
        ['wide', 'thumb'],
        'entries keep their names and order',
      );
      assert.true(
        attrs.captures.every(
          (capture: Record<string, unknown>) => capture.url === null,
        ),
        'capture-only entries carry url: null (one shape with the canonical path), never an absent url',
      );
    });

    test('rejects a batch over the capture cap', async function (assert) {
      let captures = Array.from({ length: 13 }, (_v, i) => ({
        name: `c${i}`,
      }));
      await expectCaptureSpecRejected(assert, { captures }, 'at most 12');
    });

    test('rejects an empty captures array', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { captures: [] },
        'must not be empty',
      );
    });

    test('rejects a capture entry without a name', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { captures: [{ viewport: { width: 800, height: 600 } }] },
        'name',
      );
    });

    test('rejects duplicate capture names', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { captures: [{ name: 'same' }, { name: 'same' }] },
        'duplicated',
      );
    });

    test('rejects an unknown capture-entry field by name', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { captures: [{ name: 'typo', fullpage: true }] },
        'captures[0].fullpage',
      );
    });

    test('rejects a per-entry override that violates the bounds', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        {
          captures: [{ name: 'huge', viewport: { width: 5000, height: 600 } }],
        },
        'captures[0].viewport.width',
      );
    });

    test('rejects a per-entry clip beyond the singular default viewport', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        {
          viewport: { width: 400, height: 300 },
          captures: [
            { name: 'oob', clip: { x: 200, y: 0, width: 300, height: 100 } },
          ],
        },
        'captures[0].clip',
      );
    });

    test('a batch job carries the flat timeout, not one scaled by capture count', async function (assert) {
      // The batch ceiling is sized to finish within the sync wait, so the job
      // timeout no longer scales with entry count — a batch and a singular
      // capture both enqueue at the flat backstop.
      let dbAdapter = makeDbAdapter();
      let { queue, published } = makeQueue({
        status: 'ready',
      } as unknown as PgPrimitive);
      let app = buildApp(buildArgs(dbAdapter, queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let realmURL = 'http://example.test/';

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL,
              cardId: `${realmURL}Person/fadhlan`,
              format: 'isolated',
              captureSpec: {
                captures: Array.from({ length: 12 }, (_v, i) => ({
                  name: `c${i}`,
                })),
              },
            },
          },
        })
        .expect(201);

      assert.strictEqual(
        published[0]?.timeout,
        CAPTURE_JOB_TIMEOUT_SEC,
        'a full 12-entry batch enqueues at the flat 60s timeout',
      );
    });

    async function expectCaptureSpecRejected(
      assert: Assert,
      captureSpec: unknown,
      offendingField: string,
    ) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://example.test/Person/fadhlan',
              format: 'isolated',
              captureSpec,
            },
          },
        });

      assert.strictEqual(response.status, 400, '400 for invalid captureSpec');
      assert.ok(
        response.text.includes(offendingField),
        `names the offending field (${offendingField}) in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    }

    test('rejects oversize viewport width', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { viewport: { width: 5000, height: 800 } },
        'viewport.width',
      );
    });

    test('rejects oversize viewport height', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { viewport: { width: 800, height: 20000 } },
        'viewport.height',
      );
    });

    test('rejects deviceScaleFactor above the cap', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { deviceScaleFactor: 4 },
        'deviceScaleFactor',
      );
    });

    test('rejects fullPage combined with clip', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { fullPage: true, clip: { x: 0, y: 0, width: 100, height: 100 } },
        'fullPage',
      );
    });

    test('rejects clip that exceeds the viewport', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        {
          viewport: { width: 400, height: 300 },
          clip: { x: 100, y: 0, width: 400, height: 100 },
        },
        'clip',
      );
    });

    test('rejects clip extent beyond the viewport caps even without a viewport', async function (assert) {
      // Puppeteer captures beyond the viewport by default, so an unbounded
      // clip would be a way around the viewport cost caps.
      await expectCaptureSpecRejected(
        assert,
        { clip: { x: 0, y: 0, width: 1_000_000_000, height: 100 } },
        'clip x + width',
      );
      await expectCaptureSpecRejected(
        assert,
        { clip: { x: 0, y: 16_000, width: 100, height: 1_000 } },
        'clip y + height',
      );
    });

    test('rejects an unknown captureSpec field by name', async function (assert) {
      // A dropped typo would silently classify the request as canonical and
      // serve the wrong image.
      await expectCaptureSpecRejected(assert, { fullpage: true }, 'fullpage');
    });

    test('rejects target combined with clip', async function (assert) {
      // A `target` is an element-handle capture; it honors no clip.
      await expectCaptureSpecRejected(
        assert,
        {
          target: '[data-card-field="name"]',
          clip: { x: 0, y: 0, width: 100, height: 100 },
        },
        'target and clip',
      );
    });

    test('rejects target combined with fullPage', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { target: '[data-card-field="name"]', fullPage: true },
        'target and fullPage',
      );
    });

    test('rejects an over-long target selector', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { target: `[data-card-field="${'x'.repeat(1100)}"]` },
        'target',
      );
    });

    test('rejects an unknown nested captureSpec field by name', async function (assert) {
      await expectCaptureSpecRejected(
        assert,
        { clip: { x: 0, y: 0, width: 100, height: 100, scale: 2 } },
        'clip.scale',
      );
      await expectCaptureSpecRejected(
        assert,
        { viewport: { width: 800, height: 600, dsf: 2 } },
        'viewport.dsf',
      );
    });

    test('rejects physical pixels per edge beyond the texture cap', async function (assert) {
      // Each CSS cap alone passes; the product with deviceScaleFactor is
      // what exceeds the Chromium texture limit.
      await expectCaptureSpecRejected(
        assert,
        { viewport: { width: 800, height: 6_000 }, deviceScaleFactor: 3 },
        'viewport.height × deviceScaleFactor',
      );
      await expectCaptureSpecRejected(
        assert,
        {
          clip: { x: 0, y: 0, width: 100, height: 6_000 },
          deviceScaleFactor: 3,
        },
        'clip.height × deviceScaleFactor',
      );
    });

    test('rejects without auth', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));

      let response = await supertest(app.callback())
        .post('/_capture')
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://example.test/Person/fadhlan',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 401, '401 without auth');
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects missing realmURL', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              cardId: 'http://example.test/Person/fadhlan',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects missing cardId', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects invalid format', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://example.test/Person/fadhlan',
              format: 'nonsense',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.ok(
        response.text.includes('format'),
        'mentions format in the error message',
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects a cardId outside the realm', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://other.test/Person/fadhlan',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.ok(response.text.includes('cardId must be within realmURL'));
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('a fileURL enqueues a file capture of that file', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let fileURL = 'http://example.test/brand/guide.html';

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              fileURL,
              format: 'isolated',
            },
          },
        })
        .expect(201);

      assert.strictEqual(published.length, 1, 'published exactly one job');
      let args = published[0]?.args as Record<string, unknown>;
      assert.strictEqual(args.cardId, fileURL, 'the job captures the file');
      assert.strictEqual(args.sourceKind, 'file', 'as a file rendering');
      assert.strictEqual(args.runAs, '@someone:localhost', 'as the requester');
    });

    test('a null cardId beside a fileURL reads as absent', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              cardId: null,
              fileURL: 'http://example.test/brand/guide.html',
              format: 'isolated',
            },
          },
        })
        .expect(201);

      assert.strictEqual(
        (published[0]?.args as Record<string, unknown>)?.sourceKind,
        'file',
      );
    });

    test('rejects cardId and fileURL together', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://example.test/Person/fadhlan',
              fileURL: 'http://example.test/brand/guide.html',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.ok(
        response.text.includes('cardId and fileURL are mutually exclusive'),
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects a fileURL outside the realm', async function (assert) {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );

      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            attributes: {
              realmURL: 'http://example.test/',
              fileURL: 'http://other.test/brand/guide.html',
              format: 'isolated',
            },
          },
        });

      assert.strictEqual(response.status, 400);
      assert.ok(response.text.includes('fileURL must be within realmURL'));
      assert.deepEqual(published, [], 'does not enqueue any job');
    });
    // Posts a request with the given format + captureSpec and returns the raw
    // supertest response plus the published-job list, so envelope tests can
    // assert on either the 201 forward or the 400 rejection.
    async function postCapture(
      format: string,
      captureSpec: unknown,
    ): Promise<{ response: supertest.Response; published: unknown[] }> {
      let { queue, published } = makeQueue({ status: 'ready' });
      let app = buildApp(buildArgs(makeDbAdapter(), queue));
      let token = createJWT(
        { user: '@someone:localhost', sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let response = await supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: 'http://example.test/',
              cardId: 'http://example.test/Person/fadhlan',
              format,
              ...(captureSpec === undefined ? {} : { captureSpec }),
            },
          },
        });
      return { response, published };
    }

    test('rejects fitted without an envelope', async function (assert) {
      let { response, published } = await postCapture('fitted', undefined);
      assert.strictEqual(
        response.status,
        400,
        '400 for fitted without envelope',
      );
      assert.ok(
        response.text.includes('envelope'),
        `names envelope in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects atom as an unsupported capture format', async function (assert) {
      // Atom's rendering through the envelope box is unspecified (its base
      // wrapper is intrinsic-size inline-block, not a box-filling size
      // container), so the format is refused until that capture is defined.
      let { response, published } = await postCapture('atom', {
        envelope: { width: 120, height: 40 },
      });
      assert.strictEqual(response.status, 400, '400 for atom format');
      assert.ok(
        response.text.includes('format'),
        `names format in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('accepts fitted with an envelope and forwards it', async function (assert) {
      let { response, published } = await postCapture('fitted', {
        envelope: { width: 250, height: 275 },
      });
      assert.strictEqual(response.status, 201, 'fitted + envelope is accepted');
      assert.strictEqual(published.length, 1, 'enqueues the job');
      assert.deepEqual(
        ((published[0] as { args?: Record<string, unknown> })?.args ?? {})
          .captureSpec,
        { envelope: { width: 250, height: 275 } },
        'envelope forwarded verbatim into the job args',
      );
    });

    test('rejects an envelope on isolated format', async function (assert) {
      let { response, published } = await postCapture('isolated', {
        envelope: { width: 250, height: 275 },
      });
      assert.strictEqual(
        response.status,
        400,
        '400 for envelope on a viewport-filling format',
      );
      assert.ok(
        response.text.includes('envelope'),
        `names envelope in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects a non-integer envelope dimension', async function (assert) {
      let { response, published } = await postCapture('fitted', {
        envelope: { width: 250.5, height: 275 },
      });
      assert.strictEqual(response.status, 400, '400 for fractional envelope');
      assert.ok(
        response.text.includes('envelope'),
        `names envelope in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects an unknown envelope field by name', async function (assert) {
      let { response, published } = await postCapture('fitted', {
        envelope: { width: 250, height: 275, depth: 3 },
      });
      assert.strictEqual(response.status, 400, '400 for unknown envelope key');
      assert.ok(
        response.text.includes('envelope.depth'),
        `names the offending field: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects an envelope past the physical-pixel cap', async function (assert) {
      // 6000 CSS px at 3x is ~18k physical px, past the Chromium texture cap
      // — the same composition rule the viewport and clip obey.
      let { response, published } = await postCapture('fitted', {
        envelope: { width: 400, height: 6000 },
        deviceScaleFactor: 3,
      });
      assert.strictEqual(response.status, 400, '400 for oversize envelope');
      assert.ok(
        response.text.includes('envelope.height × deviceScaleFactor'),
        `names the offending field: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('rejects a fitted batch entry missing an envelope', async function (assert) {
      // The singular envelope acts as a batch-wide default; an entry that
      // overrides nothing inherits it, but here neither the singular spec nor
      // the second entry supplies one.
      let { response, published } = await postCapture('fitted', {
        captures: [
          { name: 'ok', envelope: { width: 150, height: 170 } },
          { name: 'missing' },
        ],
      });
      assert.strictEqual(
        response.status,
        400,
        '400 when an entry has no envelope',
      );
      assert.ok(
        response.text.includes('captures[1]'),
        `names the offending entry: ${response.text}`,
      );
      assert.ok(
        response.text.includes('envelope'),
        `names envelope in the error: ${response.text}`,
      );
      assert.deepEqual(published, [], 'does not enqueue any job');
    });

    test('folds a singular envelope default into fitted batch entries', async function (assert) {
      let { response, published } = await postCapture('fitted', {
        // Singular envelope is the batch-wide default.
        envelope: { width: 200, height: 200 },
        captures: [
          { name: 'inherit' },
          { name: 'override', envelope: { width: 400, height: 300 } },
        ],
      });
      assert.strictEqual(response.status, 201, 'fitted batch accepted');
      assert.deepEqual(
        ((published[0] as { args?: Record<string, unknown> })?.args ?? {})
          .captureSpec,
        {
          captures: [
            { name: 'inherit', envelope: { width: 200, height: 200 } },
            { name: 'override', envelope: { width: 400, height: 300 } },
          ],
        },
        'each entry carries its effective envelope',
      );
    });
  });

  module('/_capture persistence', function (hooks) {
    const REALM_URL = 'http://example.test/';
    const CARD_ID = `${REALM_URL}Person/fadhlan`;
    // Who `post` sends as by default.
    const REQUESTER = '@someone:localhost';
    const PNG_BYTES = new TextEncoder().encode('stub-png-bytes');
    const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64');
    const READY: CapturePrerenderResponse = {
      status: 'ready',
      base64: PNG_BASE64,
      width: 800,
      height: 600,
      contentType: 'image/png',
    };

    let dbAdapter: PgAdapter;
    let adapter: FakeMediaCacheAdapter;

    setupDB(hooks, {
      beforeEach: async (_dbAdapter: PgAdapter): Promise<void> => {
        dbAdapter = _dbAdapter;
        adapter = new FakeMediaCacheAdapter();
        // A capture is for a reader of the realm; `@stranger:localhost` is
        // deliberately left without permissions for the negative tests.
        await registerServedRealm(dbAdapter, REALM_URL);
        await insertPermissions(dbAdapter, new URL(REALM_URL), {
          '@someone:localhost': ['read'],
        });
      },
    });

    function makePersistQueue(
      behavior: 'ready' | 'never' | 'reject',
      ready: CapturePrerenderResponse = READY,
    ): {
      queue: QueuePublisher;
      published: Array<QueuePublishArgs<unknown>>;
    } {
      let published: Array<QueuePublishArgs<unknown>> = [];
      let nextId = 1;
      let queue: QueuePublisher = {
        async publish<TResult = PgPrimitive>(
          args: QueuePublishArgs<TResult>,
        ): Promise<Job<TResult>> {
          published.push(args as QueuePublishArgs<unknown>);
          let notifier = new Deferred<TResult>();
          if (behavior === 'ready') {
            notifier.fulfill(ready as unknown as TResult);
          } else if (behavior === 'reject') {
            notifier.reject(new Error('job rejected'));
          }
          return {
            id: nextId++,
            get done() {
              return notifier.promise;
            },
          } as Job<TResult>;
        },
        async destroy() {},
      };
      return { queue, published };
    }

    function persistApp(
      queue: QueuePublisher,
      opts: { captureSyncWaitMs?: number } = {},
    ) {
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_capture',
        jwtMiddleware(realmSecretSeed, dbAdapter),
        captureRoute({
          dbAdapter,
          queue,
          mediaCacheAdapter: adapter,
          ...opts,
        }),
      );
      app.use(router.routes());
      return app;
    }

    async function seedInstanceRow(
      generation = 1,
      opts: { hasError?: boolean } = {},
    ) {
      let { nameExpressions, valueExpressions } = asExpressions(
        {
          url: `${CARD_ID}.json`,
          file_alias: CARD_ID,
          realm_url: REALM_URL,
          type: 'instance',
          generation,
          last_modified: Date.now(),
          resource_created_at: Date.now(),
          is_deleted: false,
          pristine_doc: { attributes: {} },
          ...(opts.hasError
            ? { has_error: true, error_doc: { message: 'index error' } }
            : {}),
        },
        { jsonFields: ['pristine_doc', 'error_doc'] },
      );
      await query(
        dbAdapter,
        insert('boxel_index', nameExpressions, valueExpressions),
      );
    }

    function post(
      app: Koa,
      attributes: Record<string, unknown>,
      user = '@someone:localhost',
    ) {
      let token = createJWT(
        { user, sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      return supertest(app.callback())
        .post('/_capture')
        .set('Authorization', `Bearer ${token}`)
        .send({ data: { type: 'capture', attributes } });
    }

    test('a capture of an indexed card enqueues with the DSL-matching persist identity and returns a served URL', async function (assert) {
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.deepEqual((published[0]?.args as any)?.persist, {
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        lane: 'on-demand',
      });

      let attrs = response.body.data.attributes;
      assert.strictEqual(attrs.status, 'ready');
      assert.strictEqual(attrs.base64, PNG_BASE64, 'top-level mirror intact');
      assert.strictEqual(attrs.width, 800);
      assert.strictEqual(attrs.height, 600);
      assert.deepEqual(attrs.captures, [
        {
          name: null,
          url: `${REALM_URL}_capture/Person/fadhlan`,
          width: 800,
          height: 600,
          deviceScaleFactor: null,
          base64: PNG_BASE64,
        },
      ]);
    });

    test('the POST surface emits a request telemetry record whose correlation id rides the job args', async function (assert) {
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('ready');
      let perfEvents: CapturePerfEvent[] = [];
      setCapturePerfSink((event) => perfEvents.push(event));
      try {
        await post(persistApp(queue), {
          realmURL: REALM_URL,
          cardId: CARD_ID,
          format: 'isolated',
        })
          .set('x-boxel-logging-correlation-id', 'corr-post-1')
          .expect(201);
      } finally {
        setCapturePerfSink(undefined);
      }

      let request = perfEvents.find(
        (event): event is CaptureRequestPerfEvent =>
          event.eventType === 'request',
      );
      assert.strictEqual(request?.surface, 'post');
      assert.strictEqual(request?.outcome, 'rendered');
      assert.strictEqual(request?.correlationId, 'corr-post-1');
      assert.strictEqual(request?.lane, 'on-demand');
      assert.strictEqual(typeof request?.generationLookupMs, 'number');
      assert.strictEqual(typeof request?.ledgerLookupMs, 'number');
      assert.strictEqual(typeof request?.enqueueMs, 'number');
      assert.strictEqual(typeof request?.jobWaitMs, 'number');
      assert.strictEqual(typeof request?.jobId, 'number');

      let args = published[0]?.args as Record<string, unknown>;
      assert.strictEqual(args?.surface, 'post');
      assert.strictEqual(args?.loggingCorrelationId, 'corr-post-1');
    });

    test('a rejected job still emits an error request record', async function (assert) {
      await seedInstanceRow();
      let { queue } = makePersistQueue('reject');
      let perfEvents: CapturePerfEvent[] = [];
      setCapturePerfSink((event) => perfEvents.push(event));
      try {
        await post(persistApp(queue), {
          realmURL: REALM_URL,
          cardId: CARD_ID,
          format: 'isolated',
        }).expect(500);
      } finally {
        setCapturePerfSink(undefined);
      }

      let request = perfEvents.find(
        (event): event is CaptureRequestPerfEvent =>
          event.eventType === 'request',
      );
      assert.strictEqual(
        request?.outcome,
        'error',
        'a rejected job reads as a rise in error, not a drop in request volume',
      );
      assert.strictEqual(typeof request?.jobId, 'number');
      assert.strictEqual(typeof request?.enqueueMs, 'number');
      assert.strictEqual(typeof request?.jobWaitMs, 'number');
    });

    test('a ledger hit reports the ledger row’s own lane', async function (assert) {
      await seedInstanceRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: REALM_AUTHORITY_RENDER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'declared',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');
      let perfEvents: CapturePerfEvent[] = [];
      setCapturePerfSink((event) => perfEvents.push(event));
      try {
        await post(persistApp(queue), {
          realmURL: REALM_URL,
          cardId: CARD_ID,
          format: 'isolated',
        }).expect(201);
      } finally {
        setCapturePerfSink(undefined);
      }

      assert.deepEqual(published, [], 'no job was enqueued');
      let request = perfEvents.find(
        (event): event is CaptureRequestPerfEvent =>
          event.eventType === 'request',
      );
      assert.strictEqual(request?.outcome, 'hit');
      assert.strictEqual(
        request?.lane,
        'declared',
        'the hit carries the row lane, matching the GET surface',
      );
    });

    test('a non-default format shows up in the served URL', async function (assert) {
      await seedInstanceRow();
      let { queue } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'embedded',
      }).expect(201);

      assert.strictEqual(
        response.body.data.attributes.captures[0].url,
        `${REALM_URL}_capture/Person/fadhlan?format=embedded`,
      );
    });

    test('includeBase64: false omits the bytes everywhere', async function (assert) {
      await seedInstanceRow();
      let { queue } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        includeBase64: false,
      }).expect(201);

      let attrs = response.body.data.attributes;
      assert.false('base64' in attrs, 'no top-level base64');
      assert.false('base64' in attrs.captures[0], 'no per-capture base64');
      assert.strictEqual(attrs.width, 800, 'dimensions still mirror');
    });

    test("a capture drawn as another reader is not the requester's hit", async function (assert) {
      await seedInstanceRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: '@other-reader:localhost',
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual(
        published.length,
        1,
        "the requester's capture renders, since the one in the ledger draws what another reader may see",
      );
      assert.strictEqual(
        (published[0]?.args as any)?.runAs,
        REQUESTER,
        'and it renders as the requester',
      );
    });

    test('a ledger hit answers with zero render work', async function (assert) {
      await seedInstanceRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.deepEqual(published, [], 'no job was enqueued');
      let attrs = response.body.data.attributes;
      assert.strictEqual(attrs.status, 'ready');
      assert.strictEqual(attrs.base64, PNG_BASE64, 'bytes come from the store');
      assert.strictEqual(attrs.width, 800);
      assert.strictEqual(attrs.height, 600);
      assert.strictEqual(
        attrs.captures[0].url,
        `${REALM_URL}_capture/Person/fadhlan`,
      );
    });

    const FILE_URL = `${REALM_URL}brand/guide.html`;

    async function seedFileRow(
      generation = 1,
      {
        url = FILE_URL,
        alias = FILE_URL,
      }: { url?: string; alias?: string } = {},
    ) {
      let { nameExpressions, valueExpressions } = asExpressions(
        {
          url,
          file_alias: alias,
          realm_url: REALM_URL,
          type: 'file',
          generation,
          last_modified: Date.now(),
          resource_created_at: Date.now(),
          is_deleted: false,
          pristine_doc: { attributes: {} },
        },
        { jsonFields: ['pristine_doc'] },
      );
      await query(
        dbAdapter,
        insert('boxel_index', nameExpressions, valueExpressions),
      );
    }

    test('a capture of an indexed file persists under the file row and answers with its served URL', async function (assert) {
      await seedFileRow(3);
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        fileURL: FILE_URL,
        format: 'isolated',
      }).expect(201);

      let args = published[0]?.args as any;
      assert.strictEqual(args?.sourceKind, 'file');
      assert.deepEqual(
        args?.persist,
        {
          realmURL: REALM_URL,
          sourceURL: FILE_URL,
          captureSpecHash: await captureSpecHash({ format: 'isolated' }),
          sourceGeneration: 3,
          lane: 'on-demand',
        },
        "the file is keyed by its own URL and its row's generation",
      );
      assert.deepEqual(response.body.data.attributes.captures, [
        {
          name: null,
          url: `${REALM_URL}_capture/brand/guide.html`,
          width: 800,
          height: 600,
          deviceScaleFactor: null,
          base64: PNG_BASE64,
        },
      ]);
    });

    test('a file capture answers from its ledger entry with zero render work', async function (assert) {
      await seedFileRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: FILE_URL,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        fileURL: FILE_URL,
        format: 'isolated',
      }).expect(201);

      assert.deepEqual(published, [], 'no job was enqueued');
      let attrs = response.body.data.attributes;
      assert.strictEqual(attrs.base64, PNG_BASE64, 'bytes come from the store');
      assert.strictEqual(
        attrs.captures[0].url,
        `${REALM_URL}_capture/brand/guide.html`,
        "the file's served URL keeps its extension",
      );
    });

    test('an extensionless fileURL does not resolve to a file row by its alias', async function (assert) {
      // A `.json` file's row carries the extensionless id as its alias — the
      // spelling a card capture of that id is keyed by. A file request in that
      // spelling must not find the row, or it would key its capture as the
      // card's.
      await seedFileRow(1, { url: `${CARD_ID}.json`, alias: CARD_ID });
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        fileURL: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual((published[0]?.args as any)?.persist, null);
    });

    test('a file without a registered extension is captured but not persisted', async function (assert) {
      // `notes` shares its spelling with a card id, so persisting it would key
      // its capture as a card capture of `notes`.
      await seedFileRow(1, {
        url: `${REALM_URL}notes`,
        alias: `${REALM_URL}notes`,
      });
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        fileURL: `${REALM_URL}notes`,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual((published[0]?.args as any)?.sourceKind, 'file');
      assert.strictEqual((published[0]?.args as any)?.persist, null);
    });

    test("an instance row does not stand in for a file's liveness", async function (assert) {
      // A card's own row is not the file row a file capture is keyed by, so
      // naming the card's `.json` as a file finds no live file and persists
      // nothing.
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        fileURL: `${CARD_ID}.json`,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual((published[0]?.args as any)?.persist, null);
    });

    test('a default-valued captureSpec still answers from the ledger', async function (assert) {
      // `{ fullPage: false, deviceScaleFactor: 1 }` is the canonical capture
      // spelled explicitly — it must keep the ledger fast path rather than
      // classify as a custom capture.
      await seedInstanceRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec: { fullPage: false, deviceScaleFactor: 1 },
      }).expect(201);

      assert.deepEqual(published, [], 'no job was enqueued');
      assert.strictEqual(
        response.body.data.attributes.captures[0].url,
        `${REALM_URL}_capture/Person/fadhlan`,
        'the canonical served URL is returned',
      );
    });

    test('a custom captureSpec persists under its own capture identity and returns its served URL', async function (assert) {
      await seedInstanceRow();
      // A canonical (format-only) capture exists; the custom-spec request
      // must not serve it — the two specs are distinct capture identities,
      // so a canonical entry is the wrong image for this request.
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');
      let captureSpec = { viewport: { width: 1280, height: 800 } };

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec,
      }).expect(201);

      assert.strictEqual(
        published.length,
        1,
        'renders fresh instead of answering from the canonical ledger entry',
      );
      assert.deepEqual(
        (published[0]?.args as any)?.captureSpec,
        captureSpec,
        'the custom spec reaches the job',
      );
      assert.deepEqual(
        (published[0]?.args as any)?.persist,
        {
          realmURL: REALM_URL,
          sourceURL: CARD_ID,
          captureSpecHash: await captureSpecHash({
            format: 'isolated',
            ...captureSpec,
          }),
          sourceGeneration: 1,
          lane: 'on-demand',
        },
        'the persist identity hashes the full spec, overrides included',
      );
      assert.strictEqual(
        response.body.data.attributes.captures[0].url,
        `${REALM_URL}_capture/Person/fadhlan?viewport=1280x800`,
        'the served URL carries the spec so it round-trips through the GET DSL',
      );
    });

    test('a custom captureSpec answers from its own ledger entry with zero render work', async function (assert) {
      await seedInstanceRow();
      let captureSpec = {
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 2,
      };
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({
          format: 'isolated',
          ...captureSpec,
        }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 2560,
        height: 1600,
      });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec,
      }).expect(201);

      assert.deepEqual(published, [], 'no job was enqueued');
      let capture = response.body.data.attributes.captures[0];
      assert.strictEqual(
        capture.url,
        `${REALM_URL}_capture/Person/fadhlan?viewport=1280x800&dsf=2`,
      );
      assert.strictEqual(
        capture.deviceScaleFactor,
        2,
        'the spec-declared scale factor is reported',
      );
    });

    test('an edited card misses the stale ledger entry and re-captures', async function (assert) {
      await seedInstanceRow(2);
      // A capture of generation 1 exists, but the instance has moved on.
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
      });
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual(published.length, 1, 'a fresh capture was enqueued');
      assert.strictEqual(
        ((published[0]?.args as any)?.persist as { sourceGeneration: number })
          .sourceGeneration,
        2,
        'the persist identity carries the current generation',
      );
    });

    test('a wait that outruns the budget answers 503 + Retry-After', async function (assert) {
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('never');

      let response = await post(persistApp(queue, { captureSyncWaitMs: 50 }), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      });

      assert.strictEqual(response.status, 503);
      assert.ok(Number(response.headers['retry-after']) >= 1);
      assert.strictEqual(
        published.length,
        1,
        'the capture is in flight; its job persists the result for the retry',
      );
    });

    test('an unindexed card still captures, without persisting', async function (assert) {
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.strictEqual((published[0]?.args as any)?.persist, null);
      let attrs = response.body.data.attributes;
      assert.strictEqual(attrs.base64, PNG_BASE64, 'legacy shape intact');
      assert.false('captures' in attrs, 'no served URL without a persist');
    });

    test('a pdf capture persists under its own identity and returns its ?type=pdf URL', async function (assert) {
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec: { type: 'pdf' },
      }).expect(201);

      assert.deepEqual(
        (published[0]?.args as any)?.captureSpec,
        { type: 'pdf' },
        'the encoding rides the job args to the engine',
      );
      assert.deepEqual(
        (published[0]?.args as any)?.persist,
        {
          realmURL: REALM_URL,
          sourceURL: CARD_ID,
          captureSpecHash: await captureSpecHash({
            format: 'isolated',
            type: 'pdf',
          }),
          sourceGeneration: 1,
          lane: 'on-demand',
        },
        'the persist identity hashes the encoding in',
      );
      assert.strictEqual(
        response.body.data.attributes.captures[0].url,
        `${REALM_URL}_capture/Person/fadhlan?type=pdf`,
        'the served URL carries the encoding so it round-trips through the GET DSL',
      );
    });

    test('a pdf capture reports its page count where a raster one reports dimensions', async function (assert) {
      // A paged document has no single pixel extent, so the page count the
      // engine bounds it against is the only extent the caller can read; it
      // rides out beside the durable URL the capture persisted under.
      await seedInstanceRow();
      let pdfBase64 = Buffer.from('%PDF-1.4 fake-paged-bytes').toString(
        'base64',
      );
      let { queue } = makePersistQueue('ready', {
        status: 'ready',
        base64: pdfBase64,
        contentType: 'application/pdf',
        captures: [
          {
            name: 'default',
            base64: pdfBase64,
            deviceScaleFactor: 1,
            pageCount: 3,
          },
        ],
      });

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec: { type: 'pdf' },
      }).expect(201);

      let attrs = response.body.data.attributes;
      assert.strictEqual(
        attrs.contentType,
        'application/pdf',
        'the response declares the paged encoding',
      );
      assert.deepEqual(
        attrs.captures,
        [
          {
            name: null,
            url: `${REALM_URL}_capture/Person/fadhlan?type=pdf`,
            width: null,
            height: null,
            deviceScaleFactor: 1,
            pageCount: 3,
            base64: pdfBase64,
          },
        ],
        'the page count rides out with the served URL, and no pixel extent is invented',
      );
    });

    test('a target capture is capture-only: no persist identity, no served URL', async function (assert) {
      // `target` crops to one element but sits outside the identity pick
      // (viewport/dsf/fullPage/clip), so persisting it would alias the
      // element crop onto the geometry-only ledger key — the bare
      // `_capture/` URL would then serve the crop.
      await seedInstanceRow();
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
        captureSpec: { target: '.avatar' },
      }).expect(201);

      assert.strictEqual(
        (published[0]?.args as any)?.persist,
        null,
        'an indexed card still gets no persist identity for a target capture',
      );
      let attrs = response.body.data.attributes;
      assert.strictEqual(
        attrs.base64,
        PNG_BASE64,
        'the capture bytes come back',
      );
      assert.false('captures' in attrs, 'no served URL for a target capture');
    });

    test('a caller without realm read is refused before anything is captured or served', async function (assert) {
      await seedInstanceRow();
      let ledgerBytes = new TextEncoder().encode('private-ledger-bytes');
      let ledgerBase64 = Buffer.from(ledgerBytes).toString('base64');
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: ledgerBytes,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(
        persistApp(queue),
        { realmURL: REALM_URL, cardId: CARD_ID, format: 'isolated' },
        '@stranger:localhost',
      ).expect(403);

      assert.deepEqual(
        response.body,
        {
          errors: [
            `@stranger:localhost does not have enough permission to read ${REALM_URL}`,
          ],
        },
        'refused as the realm server refuses a caller its ACL declines',
      );
      assert.strictEqual(published.length, 0, 'no capture job is queued');
      assert.notOk(
        response.text.includes(ledgerBase64),
        'the stored capture bytes never reach a caller without read',
      );
    });

    test('a realm this server does not register is not found', async function (assert) {
      let { queue, published } = makePersistQueue('ready');
      let elsewhere = 'http://elsewhere.test/';

      let response = await post(persistApp(queue), {
        realmURL: elsewhere,
        cardId: `${elsewhere}Person/fadhlan`,
        format: 'isolated',
      }).expect(404);

      assert.deepEqual(response.body, {
        errors: [`Realm not found: ${elsewhere}`],
      });
      assert.strictEqual(published.length, 0, 'no capture job is queued');
    });

    test('an errored instance captures without persisting', async function (assert) {
      await seedInstanceRow(1, { hasError: true });
      let { queue, published } = makePersistQueue('ready');

      let response = await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      // An errored instance can never serve on the GET `_capture/` route
      // (its liveness gate excludes effective-error rows), so persisting
      // here would return a served URL that 404s.
      assert.strictEqual((published[0]?.args as any)?.persist, null);
      assert.false('captures' in response.body.data.attributes);
    });

    test('a ledger hit refreshes a stale last-accessed stamp', async function (assert) {
      await seedInstanceRow();
      await putMedia(dbAdapter, adapter, {
        renderedAs: REQUESTER,
        realmURL: REALM_URL,
        sourceURL: CARD_ID,
        captureSpecHash: await captureSpecHash({ format: 'isolated' }),
        sourceGeneration: 1,
        bytes: PNG_BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
        width: 800,
        height: 600,
      });
      // Age the entry past the touch throttle so the hit must bump it —
      // otherwise a capture consumed only through this endpoint looks idle
      // to the GC's on-demand TTL while in active use.
      let staleStamp = Date.now() - 25 * 60 * 60 * 1000;
      await query(dbAdapter, [
        `UPDATE media_cache_ledger SET last_accessed_at =`,
        param(staleStamp),
        `WHERE realm_url =`,
        param(REALM_URL),
        `AND source_url =`,
        param(CARD_ID),
      ]);
      let { queue, published } = makePersistQueue('ready');

      await post(persistApp(queue), {
        realmURL: REALM_URL,
        cardId: CARD_ID,
        format: 'isolated',
      }).expect(201);

      assert.deepEqual(published, [], 'answered from the ledger');
      let rows = (await query(dbAdapter, [
        `SELECT last_accessed_at FROM media_cache_ledger WHERE realm_url =`,
        param(REALM_URL),
        `AND source_url =`,
        param(CARD_ID),
      ])) as { last_accessed_at: string | number }[];
      assert.true(
        Number(rows[0]?.last_accessed_at) > staleStamp,
        'the hit bumped last_accessed_at',
      );
    });
  });

  module('capture queue twin estimate', function (hooks) {
    let dbAdapter: PgAdapter;

    setupDB(hooks, {
      beforeEach: async (_dbAdapter: PgAdapter): Promise<void> => {
        dbAdapter = _dbAdapter;
      },
    });

    test('hasTwin requires the runAs the caller would render under', async function (assert) {
      let concurrencyGroup = 'capture:http://example.test/';
      let persist = {
        realmURL: 'http://example.test/',
        sourceURL: 'http://example.test/Person/fadhlan',
        captureSpecHash: 'abc123',
        sourceGeneration: 1,
        lane: 'on-demand',
      };
      let { nameExpressions, valueExpressions } = asExpressions(
        {
          job_type: 'capture',
          concurrency_group: concurrencyGroup,
          args: {
            cardId: persist.sourceURL,
            format: 'isolated',
            runAs: '@owner:localhost',
            persist,
          },
        },
        { jsonFields: ['args'] },
      );
      await query(dbAdapter, insert('jobs', nameExpressions, valueExpressions));

      let twinKey = {
        sourceURL: persist.sourceURL,
        captureSpecHash: persist.captureSpecHash,
        sourceGeneration: persist.sourceGeneration,
      };
      let sameIdentity = await estimateCaptureQueueWait(
        dbAdapter,
        concurrencyGroup,
        { ...twinKey, runAs: '@owner:localhost' },
      );
      assert.true(
        sameIdentity.hasTwin,
        'a same-runAs pending job is a joinable twin',
      );

      // A persist-target match under a different runAs is a job the caller
      // cannot join (the coalesce key includes runAs), so reporting it as a
      // twin would wave a gate-skipping request into a lane that then
      // renders anyway.
      let differentRunAs = await estimateCaptureQueueWait(
        dbAdapter,
        concurrencyGroup,
        { ...twinKey, runAs: '@someone-else:localhost' },
      );
      assert.false(
        differentRunAs.hasTwin,
        'a different-runAs job is not a twin',
      );

      // The job carries no kind, so it is a card capture: a file capture of
      // the same identity cannot join it.
      let asFile = await estimateCaptureQueueWait(dbAdapter, concurrencyGroup, {
        ...twinKey,
        runAs: '@owner:localhost',
        sourceKind: 'file',
      });
      assert.false(asFile.hasTwin, 'a file capture is not a card job’s twin');
    });

    test('a job published under the former job type is a twin', async function (assert) {
      // A realm server on a previous revision publishes captures as
      // `capture-card` during a rollout.
      let concurrencyGroup = 'capture:http://example.test/';
      let persist = {
        realmURL: 'http://example.test/',
        sourceURL: 'http://example.test/Person/fadhlan',
        captureSpecHash: 'abc123',
        sourceGeneration: 1,
        lane: 'on-demand',
      };
      let { nameExpressions, valueExpressions } = asExpressions(
        {
          job_type: 'capture-card',
          concurrency_group: concurrencyGroup,
          args: {
            cardId: persist.sourceURL,
            format: 'isolated',
            runAs: '@owner:localhost',
            persist,
          },
        },
        { jsonFields: ['args'] },
      );
      await query(dbAdapter, insert('jobs', nameExpressions, valueExpressions));

      let estimate = await estimateCaptureQueueWait(
        dbAdapter,
        concurrencyGroup,
        {
          sourceURL: persist.sourceURL,
          captureSpecHash: persist.captureSpecHash,
          sourceGeneration: persist.sourceGeneration,
          runAs: '@owner:localhost',
        },
      );
      assert.true(estimate.hasTwin, 'the former-type job is joinable');
      assert.strictEqual(estimate.pending, 1, 'and counts as pending');
    });
  });

  module('capture coalesce decision', function () {
    const PERSIST = {
      realmURL: 'http://example.test/',
      sourceURL: 'http://example.test/Person/fadhlan',
      captureSpecHash: 'abc123',
      sourceGeneration: 1,
      lane: 'on-demand',
    };

    function jobSpec(args: Record<string, unknown>): QueueJobSpec {
      return {
        jobType: 'capture',
        concurrencyGroup: 'capture:http://example.test/',
        timeout: 60,
        priority: 0,
        args: args as PgPrimitive,
      };
    }

    function canonicalArgs(): Record<string, unknown> {
      return {
        cardId: PERSIST.sourceURL,
        format: 'isolated',
        runAs: '@owner:localhost',
        captureSpec: null,
        persist: PERSIST,
      };
    }

    test('canonical persist-carrying twins join', function (assert) {
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec(canonicalArgs()),
        candidates: [{ ...jobSpec(canonicalArgs()), id: 7 }],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'join', jobId: 7 });
    });

    function customSpecArgs(): Record<string, unknown> {
      return {
        ...canonicalArgs(),
        captureSpec: { viewport: { width: 1280, height: 800 } },
        // A producer hashes the full spec into the persist identity, so a
        // custom-spec job's persist differs from the canonical one's.
        persist: { ...PERSIST, captureSpecHash: 'custom456' },
      };
    }

    test('a capture joins a twin published under the former job type', function (assert) {
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec(canonicalArgs()),
        candidates: [
          { ...jobSpec(canonicalArgs()), jobType: 'capture-card', id: 7 },
        ],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'join', jobId: 7 });
    });

    test('a card capture and a file capture of one URL are never twins', function (assert) {
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec({ ...canonicalArgs(), sourceKind: 'file' }),
        candidates: [
          { ...jobSpec({ ...canonicalArgs(), sourceKind: 'card' }), id: 7 },
        ],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('same-spec custom captures join like canonical ones', function (assert) {
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec(customSpecArgs()),
        candidates: [{ ...jobSpec(customSpecArgs()), id: 7 }],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'join', jobId: 7 });
    });

    test('a captureSpec mismatch is never a twin, even under one persist identity', function (assert) {
      // Belt-and-braces against a producer whose spec and hash disagree:
      // joining hands the caller the twin's render verbatim, so the specs
      // themselves must match, not just their claimed hash.
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec(customSpecArgs()),
        candidates: [
          {
            ...jobSpec({
              ...customSpecArgs(),
              captureSpec: { viewport: { width: 640, height: 480 } },
            }),
            id: 7,
          },
        ],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('a custom capture never joins a canonical twin', function (assert) {
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec(customSpecArgs()),
        candidates: [{ ...jobSpec(canonicalArgs()), id: 7 }],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'insert' });
    });

    test('an output-encoding or media mismatch is never a twin', function (assert) {
      // Directly-constructed args: the wire parse still gates non-default
      // type/media values, but the comparator must already refuse them so
      // that unlocking a value cannot silently join a pdf request onto a
      // png render (or a print-media render onto a screen one).
      for (let extra of [{ type: 'pdf' }, { media: 'print' }]) {
        let base = customSpecArgs();
        let decision = chooseCaptureCoalesceDecision({
          incoming: jobSpec({
            ...base,
            captureSpec: { ...(base.captureSpec as object), ...extra },
          }),
          candidates: [{ ...jobSpec(customSpecArgs()), id: 7 }],
          inFlightCandidates: [],
        });
        assert.deepEqual(
          decision,
          { type: 'insert' },
          `a spec differing only in ${Object.keys(extra)[0]} does not join`,
        );
      }
    });

    test('an element-target mismatch is never a twin', function (assert) {
      // `target` is dropped from the persist hash (canonicalOverrides elides
      // it), so two element-crop jobs on the same card share a ledger
      // identity — the comparator is all that keeps one caller from being
      // handed the other's element crop.
      let decision = chooseCaptureCoalesceDecision({
        incoming: jobSpec({
          ...customSpecArgs(),
          captureSpec: { target: '.header' },
        }),
        candidates: [
          {
            ...jobSpec({
              ...customSpecArgs(),
              captureSpec: { target: '.footer' },
            }),
            id: 7,
          },
        ],
        inFlightCandidates: [],
      });
      assert.deepEqual(decision, { type: 'insert' });
    });
  });
});
