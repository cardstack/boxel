import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri } from '@cardstack/runtime-common';
import type { Job, QueuePublisher } from '@cardstack/runtime-common';
import {
  isRealmRefusal,
  type CaptureResult,
} from '@cardstack/mcp-server/src/realm-access';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import { realmSecretSeed, insertUser } from '../helpers/index.ts';
import { colorCoverage, decodePngRGBA } from '../helpers/png.ts';
import { FakeMediaCacheAdapter } from '../helpers/fake-media-cache-adapter.ts';
import { mintOAuthToken } from '../helpers/oauth-provider-flow.ts';
import { registerServedRealm } from '../helpers/capture-route.ts';
import { inProcessHostFor } from '../helpers/workspace-list.ts';
import { DBRateLimitStore } from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import type { McpCallReport } from '@cardstack/mcp-server/src/types';
import { VIEW_TOOL_NAME, viewTool } from '@cardstack/mcp-server/src/tools/view';
import type { McpLimits } from '../../lib/mcp-limits.ts';
import { inProcessRealmAccess } from '../../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../../lib/mcp-telemetry.ts';
import { revokeUserOAuthGrants } from '../../lib/oauth-provider/grants.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  oauthIssuer,
} from '../../lib/oauth-provider/registry.ts';
import { resourcePath } from '../../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../../realm-procedures/requester.ts';
import {
  insertBoxelApiAccessToken,
  setupServerEndpointsTest,
  testRealmURL,
} from './helpers.ts';

// Reads the grant's user may make in the private realm below.
const captureReaderUserId = '@capture-reader:localhost';

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('/_capture endpoint', function (hooks) {
    // Auth / body-validation only — the cardId never has to resolve, so use `blank`.
    let context = setupServerEndpointsTest(hooks, { fixture: 'blank' });

    hooks.beforeEach(async function () {
      await registerServedRealm(context.dbAdapter, testRealmURL.href);
    });

    test('requires auth', async function (assert) {
      let response = await context.request
        .post('/_capture')
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: testRealmURL.href,
              cardId: `${testRealmURL.href}Person/fadhlan`,
              format: 'isolated',
            },
          },
        });
      assert.strictEqual(response.status, 401, 'HTTP 401 without auth');
    });

    // Clients installed and pinned independently of this server (released
    // boxel-cli versions, a host tab still running an older build) post to the
    // endpoint's former names. 401 rather than 404 is the assertion that
    // matters: it says each path is routed to the same handler.
    for (let formerName of ['/_capture-card', '/_screenshot-card']) {
      test(`still answers to ${formerName}`, async function (assert) {
        let response = await context.request
          .post(formerName)
          .set('Content-Type', 'application/vnd.api+json')
          .send({
            data: {
              type: 'capture',
              attributes: {
                realmURL: testRealmURL.href,
                cardId: `${testRealmURL.href}Person/fadhlan`,
                format: 'isolated',
              },
            },
          });
        assert.strictEqual(
          response.status,
          401,
          'routed to the capture handler, not unrouted',
        );
      });
    }

    test('rejects missing realmURL', async function (assert) {
      let matrixUserId = '@capture-test1:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_capture1',
        'capture1@example.com',
      );

      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'capture',
            attributes: {
              cardId: `${testRealmURL.href}Person/fadhlan`,
              format: 'isolated',
            },
          },
        });
      assert.strictEqual(response.status, 400, 'HTTP 400 for missing realmURL');
    });

    test('rejects missing cardId', async function (assert) {
      let matrixUserId = '@capture-test2:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_capture2',
        'capture2@example.com',
      );

      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: testRealmURL.href,
              format: 'isolated',
            },
          },
        });
      assert.strictEqual(response.status, 400, 'HTTP 400 for missing cardId');
    });

    test('rejects invalid format', async function (assert) {
      let matrixUserId = '@capture-test3:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_capture3',
        'capture3@example.com',
      );

      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: testRealmURL.href,
              cardId: `${testRealmURL.href}Person/fadhlan`,
              format: 'fitted',
            },
          },
        });
      assert.strictEqual(response.status, 400, 'HTTP 400 for invalid format');
    });

    test('rejects invalid JSON body', async function (assert) {
      let matrixUserId = '@capture-test4:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_capture4',
        'capture4@example.com',
      );

      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send('not json');
      assert.strictEqual(response.status, 400, 'HTTP 400 for invalid body');
    });

    // The full e2e "can successfully take a capture" path requires a
    // running prerender server with Puppeteer plus a real card to render.
    // It is exercised manually via curl (see PR description) rather than
    // here, where setupServerEndpointsTest doesn't currently boot the
    // Puppeteer-based prerenderer for fast test runs. The validation
    // tests above cover the realm-server-side handler contract; the
    // worker task path is covered by the lean handler test in
    // `capture-test.ts`.
  });
  // An OAuth app's capture (ADR 021 §1.5) renders in a real prerender tab
  // that holds tab tokens in memory, never the user's sessions. A private
  // realm's image in the card still draws: the tab gives its auth service
  // worker a tab token for each image request.
  module('/_capture with a Boxel API OAuth token', function (hooks) {
    let context = setupServerEndpointsTest(hooks, {
      fileSystem: {
        'swatch.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#ff0000"/></svg>`,
        'framed.gts': `
          import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
          export class Framed extends CardDef {
            static displayName = 'Framed';
            @field imageURL = contains(StringField);
            static isolated = class extends Component<typeof this> {
              <template>
                <img class='swatch' src={{@model.imageURL}} alt='swatch' />
                <style scoped>
                  .swatch {
                    display: block;
                    width: 800px;
                    height: 600px;
                  }
                </style>
              </template>
            };
            static embedded = class extends Component<typeof this> {
              <template>
                <div class='embedded-swatch'></div>
                <style scoped>
                  .embedded-swatch {
                    width: 800px;
                    height: 600px;
                    background: #0000ff;
                  }
                </style>
              </template>
            };
            static fitted = class extends Component<typeof this> {
              <template>
                <div class='fitted-swatch'></div>
                <style scoped>
                  .fitted-swatch {
                    width: 100%;
                    height: 100%;
                    background: #00ff00;
                  }
                </style>
              </template>
            };
          }
        `,
        'Framed/red.json': {
          data: {
            attributes: { imageURL: `${testRealmURL.href}swatch.svg` },
            meta: {
              adoptsFrom: { module: rri('../framed'), name: 'Framed' },
            },
          },
        },
      },
      // No one else may read the realm, so the image loads only with a
      // credential.
      permissions: {
        '@node-test_realm:localhost': ['read', 'realm-owner'],
        [captureReaderUserId]: ['read'],
      },
      oauthProvider: true,
    });

    hooks.beforeEach(async function () {
      await registerServedRealm(context.dbAdapter, testRealmURL.href);
    });

    test('draws an image from the private realm the card is in', async function (assert) {
      let { token } = await insertBoxelApiAccessToken(
        context.dbAdapter,
        captureReaderUserId,
        'boxel:read',
      );
      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: testRealmURL.href,
              cardId: `${testRealmURL.href}Framed/red`,
              format: 'isolated',
            },
          },
        });
      assert.strictEqual(response.status, 201, response.text);
      let attrs = response.body?.data?.attributes;
      assert.strictEqual(
        attrs?.status,
        'ready',
        `capture completed (error: ${JSON.stringify(attrs?.error ?? 'none')})`,
      );
      let base64: string | undefined =
        attrs?.base64 ?? attrs?.captures?.[0]?.base64;
      assert.ok(base64, 'the answer carries the capture');
      let coverage = colorCoverage(base64!, [255, 0, 0]);
      assert.true(
        coverage > 0.33,
        `the image draws (${Math.round(coverage * 100)}% of the capture)`,
      );
    });

    // The connector's capture (`RealmAccess.capture`) runs the procedure the
    // route runs, for the caller the `/mcp` controller builds from a token
    // for `/mcp`: its tab tokens name `/mcp`, whose grant the realm checks
    // them against.
    const ISSUER = oauthIssuer(testRealmURL.origin);
    const MCP = buildRegistry(ISSUER).find(
      (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
    )!;

    async function mcpCaller(): Promise<RealmServerMcpCaller> {
      // The realm's permissions already gave the reader a `users` row.
      let [{ id: userId }] = (await context.dbAdapter.execute(
        `INSERT INTO users (matrix_user_id) VALUES ($1)
           ON CONFLICT (matrix_user_id)
           DO UPDATE SET matrix_user_id = EXCLUDED.matrix_user_id
           RETURNING id`,
        { bind: [captureReaderUserId] },
      )) as { id: string }[];
      let { grantId } = await mintOAuthToken(context.dbAdapter, {
        userId,
        resource: MCP.id,
        scope: 'boxel:read',
      });
      let oauthCaller = {
        user: captureReaderUserId,
        userId,
        grantId,
        clientId: 'boxel-cli',
        scopes: ['boxel:read'],
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };
      return {
        scopes: oauthCaller.scopes,
        oauthCaller,
        requester: requesterFromOAuthCaller(oauthCaller, MCP),
        callId: 'test-call',
      };
    }

    function mcpAccess(
      capture: Parameters<typeof inProcessHostFor>[5] = {
        queue: context.publisher,
      },
    ) {
      return inProcessRealmAccess(
        inProcessHostFor(
          context.dbAdapter,
          ISSUER,
          async () => undefined,
          undefined,
          undefined,
          capture,
        ),
      );
    }

    // A queue whose capture never finishes, so every call outruns its wait
    // and nothing renders.
    function neverFinishingQueue(): QueuePublisher {
      return {
        async publish<T>() {
          return {
            id: 0,
            done: new Promise<T>(() => {}),
          } as unknown as Job<T>;
        },
        async destroy() {},
      };
    }

    async function lastCaptureJob() {
      let [row] = (await context.dbAdapter.execute(
        `SELECT args FROM jobs WHERE job_type = 'capture-oauth' ORDER BY id DESC LIMIT 1`,
      )) as { args: { oauth: Record<string, unknown>; format: string } }[];
      return row?.args;
    }

    test('an /mcp caller with boxel:read draws the card from the private realm, as bytes, isolated where no format is named', async function (assert) {
      let caller = await mcpCaller();
      let outcome = await mcpAccess().capture(
        {
          realm: testRealmURL.href,
          cardId: `${testRealmURL.href}Framed/red`,
        },
        caller,
      );
      assert.notOk(isRealmRefusal(outcome), JSON.stringify(outcome));
      let { contentType, bytes } = outcome as CaptureResult;
      assert.strictEqual(contentType, 'image/png');
      let coverage = colorCoverage(
        Buffer.from(bytes).toString('base64'),
        [255, 0, 0],
      );
      assert.true(
        coverage > 0.33,
        `the image draws (${Math.round(coverage * 100)}% of the capture)`,
      );
      let job = await lastCaptureJob();
      assert.strictEqual(job?.format, 'isolated', 'the format defaults');
      assert.deepEqual(
        job?.oauth,
        {
          user: captureReaderUserId,
          grantId: caller.oauthCaller.grantId,
          resource: MCP.id,
          scopes: ['boxel:read'],
        },
        'the render is bound to the caller’s grant and names /mcp',
      );
    });

    test('an /mcp caller whose grant was revoked draws nothing', async function (assert) {
      let caller = await mcpCaller();
      await revokeUserOAuthGrants(context.dbAdapter, captureReaderUserId);
      let outcome = await mcpAccess().capture(
        {
          realm: testRealmURL.href,
          cardId: `${testRealmURL.href}Framed/red`,
          format: 'isolated',
        },
        caller,
      );
      assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
      assert.strictEqual(
        (outcome as { refused: string }).refused,
        'render-failed',
        JSON.stringify(outcome),
      );
    });

    // `boxel_view` through `/mcp`, as an MCP client calls it, with a token
    // for this server's `/mcp`: the card is named by its URL alone.
    async function viewThroughMcp(
      args: Record<string, unknown>,
      user = captureReaderUserId,
    ) {
      let [{ id: userId }] = (await context.dbAdapter.execute(
        `INSERT INTO users (matrix_user_id) VALUES ($1)
           ON CONFLICT (matrix_user_id)
           DO UPDATE SET matrix_user_id = EXCLUDED.matrix_user_id
           RETURNING id`,
        { bind: [user] },
      )) as { id: string }[];
      let { token } = await mintOAuthToken(context.dbAdapter, {
        userId,
        resource: MCP.id,
        scope: 'boxel:read',
      });
      let response = await context.request
        .post('/mcp')
        .set('Host', testRealmURL.host)
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .set('MCP-Protocol-Version', '2025-06-18')
        .set('Authorization', `Bearer ${token}`)
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: VIEW_TOOL_NAME, arguments: args },
        });
      if (response.status !== 200 || !response.body?.result) {
        throw new Error(`/mcp answered ${response.status}: ${response.text}`);
      }
      return response.body.result as {
        isError?: boolean;
        structuredContent?: { refused?: string; message?: string };
        content: (
          | { type: 'image'; data: string; mimeType: string }
          | { type: 'text'; text: string }
        )[];
      };
    }

    // Each format's template draws its own color, so the picture shows which
    // template was drawn.
    for (let [format, size, color] of [
      ['isolated', { width: 800, height: 600 }, [255, 0, 0]],
      ['embedded', { width: 800, height: 600 }, [0, 0, 255]],
      ['fitted', { width: 250, height: 170 }, [0, 255, 0]],
    ] as const) {
      test(`boxel_view through /mcp draws the card from the private realm, ${format}, named by its URL alone`, async function (assert) {
        let url = `${testRealmURL.href}Framed/red`;
        let result = await viewThroughMcp({ url, format });
        assert.notOk(result.isError, JSON.stringify(result.structuredContent));
        let [image, text] = result.content;
        assert.strictEqual(image?.type, 'image');
        image = image as { type: 'image'; data: string; mimeType: string };
        assert.strictEqual(image.mimeType, 'image/png');
        let { width, height } = decodePngRGBA(image.data);
        assert.deepEqual({ width, height }, size, 'drawn at its size');
        let coverage = colorCoverage(image.data, [...color]);
        assert.true(
          coverage > 0.33,
          `the ${format} template draws (${Math.round(coverage * 100)}% of the capture)`,
        );
        assert.deepEqual(
          text?.type === 'text' ? JSON.parse(text.text) : undefined,
          { url, kind: 'card', format, viewport: size },
          'it says what it is a picture of',
        );
        let job = await lastCaptureJob();
        assert.strictEqual(job?.format, format);
      });
    }

    test('boxel_view through /mcp refuses a user who may not read the realm, as the realm does', async function (assert) {
      let result = await viewThroughMcp(
        { url: `${testRealmURL.href}Framed/red` },
        '@capture-stranger:localhost',
      );
      assert.true(result.isError);
      assert.strictEqual(
        result.structuredContent?.refused,
        'forbidden',
        JSON.stringify(result.structuredContent),
      );
    });

    test("boxel_view through /mcp passes on the capture procedure's refusal of a format it does not draw", async function (assert) {
      let result = await viewThroughMcp({
        url: `${testRealmURL.href}Framed/red`,
        format: 'atom',
      });
      assert.true(result.isError);
      assert.strictEqual(
        result.structuredContent?.refused,
        'invalid-input',
        JSON.stringify(result.structuredContent),
      );
      assert.ok(
        result.structuredContent?.message?.startsWith('format must be one of'),
        result.structuredContent?.message,
      );
    });

    test('boxel_view through /mcp answers a URL no workspace here holds not-found', async function (assert) {
      let result = await viewThroughMcp({
        url: 'http://127.0.0.1:1/nowhere/Framed/red',
      });
      assert.true(result.isError);
      assert.strictEqual(
        result.structuredContent?.refused,
        'not-found',
        JSON.stringify(result.structuredContent),
      );
    });

    // `boxel_view` over the in-process access, with a queue whose renders
    // never finish, so a view waits out `captureSyncWaitMs`, and the capture
    // bucket `mcpLimits` names.
    async function viewWith(
      args: Record<string, unknown>,
      {
        captureSyncWaitMs = 50,
        mcpLimits,
      }: { captureSyncWaitMs?: number; mcpLimits?: McpLimits } = {},
      caller?: RealmServerMcpCaller,
    ) {
      let realmFor = async (url: URL) =>
        url.href.startsWith(context.testRealm.url)
          ? context.testRealm
          : undefined;
      let access = inProcessRealmAccess(
        inProcessHostFor(
          context.dbAdapter,
          ISSUER,
          realmFor,
          undefined,
          mcpLimits,
          { queue: neverFinishingQueue(), captureSyncWaitMs },
        ),
      );
      let report: McpCallReport = {};
      let result = await viewTool.call(
        args,
        caller ?? (await mcpCaller()),
        report,
        {
          realmAccess: access,
          limits: DEFAULT_LIMITS,
          docs: NO_DOCS,
          deadline: Infinity,
        },
      );
      return { result, report };
    }

    test('boxel_view passes on a render still running when the wait ran out as unavailable, with its message', async function (assert) {
      let { result, report } = await viewWith({
        url: `${testRealmURL.href}Framed/red`,
      });
      assert.true(result.isError);
      let answer = result.structuredContent as {
        refused: string;
        message: string;
      };
      assert.strictEqual(answer.refused, 'unavailable', answer.message);
      assert.ok(
        answer.message.startsWith('The capture is still rendering.'),
        answer.message,
      );
      assert.strictEqual(report.refused, 'unavailable');
    });

    test("boxel_view takes from the connection's capture bucket, and is refused rate-limited once it is empty", async function (assert) {
      let mcpLimits: McpLimits = {
        rate: {
          ...DEFAULT_LIMITS.rate,
          capture: { burst: 1, refillPerMinute: 1 },
        },
        resultBytes: DEFAULT_LIMITS.resultBytes,
        store: new DBRateLimitStore(context.dbAdapter),
      };
      let caller = await mcpCaller();
      let url = `${testRealmURL.href}Framed/red`;
      let first = await viewWith({ url }, { mcpLimits }, caller);
      assert.strictEqual(
        (first.result.structuredContent as { refused: string }).refused,
        'unavailable',
        'the first view takes the one token, and its render is queued',
      );
      let second = await viewWith({ url }, { mcpLimits }, caller);
      let answer = second.result.structuredContent as {
        refused: string;
        retryAfterSeconds?: number;
      };
      assert.strictEqual(
        answer.refused,
        'rate-limited',
        JSON.stringify(answer),
      );
      assert.ok(
        (answer.retryAfterSeconds ?? 0) >= 1,
        'it says when to try again',
      );
    });

    test('a card that does not exist is not-found for /mcp, and a 201 that says the render failed over HTTP', async function (assert) {
      let cardId = `${testRealmURL.href}Framed/missing`;
      let outcome = await mcpAccess().capture(
        { realm: testRealmURL.href, cardId, format: 'isolated' },
        await mcpCaller(),
      );
      assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
      assert.strictEqual(
        (outcome as { refused: string }).refused,
        'not-found',
        JSON.stringify(outcome),
      );

      let { token } = await insertBoxelApiAccessToken(
        context.dbAdapter,
        captureReaderUserId,
        'boxel:read',
      );
      let response = await context.request
        .post('/_capture')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${token}`)
        .send({
          data: {
            type: 'capture',
            attributes: {
              realmURL: testRealmURL.href,
              cardId,
              format: 'isolated',
            },
          },
        });
      assert.strictEqual(response.status, 201, response.text);
      assert.notStrictEqual(
        response.body?.data?.attributes?.status,
        'ready',
        response.text,
      );
    });

    test('a capture still running when the wait runs out is unavailable for /mcp, and a retry is said to start over only where the capture is not kept', async function (assert) {
      let caller = await mcpCaller();
      let input = {
        realm: testRealmURL.href,
        cardId: `${testRealmURL.href}Framed/red`,
        format: 'isolated',
      };

      let kept = await mcpAccess({
        queue: neverFinishingQueue(),
        mediaCacheAdapter: new FakeMediaCacheAdapter(),
        captureSyncWaitMs: 50,
      }).capture(input, caller);
      assert.ok(isRealmRefusal(kept), JSON.stringify(kept));
      let keptRefusal = kept as { refused: string; message: string };
      assert.strictEqual(keptRefusal.refused, 'unavailable');
      assert.true(
        /Try again in \d+ seconds?\./.test(keptRefusal.message),
        `an isolated capture of an indexed card on a server with a store is kept, so the model is told when to retry: ${keptRefusal.message}`,
      );

      let notKept = await mcpAccess({
        queue: neverFinishingQueue(),
        captureSyncWaitMs: 50,
      }).capture(input, caller);
      assert.ok(isRealmRefusal(notKept), JSON.stringify(notKept));
      let notKeptRefusal = notKept as { refused: string; message: string };
      assert.strictEqual(notKeptRefusal.refused, 'unavailable');
      assert.true(
        notKeptRefusal.message.includes('draws it again from the start'),
        `a server with no store keeps no capture, so the model is told a retry starts over: ${notKeptRefusal.message}`,
      );
    });
  });
});
