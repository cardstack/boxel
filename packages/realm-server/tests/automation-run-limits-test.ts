import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import sinon from 'sinon';
import type { SuperTest, Test } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  CREDITS_PER_USD,
  getAutomationRun,
  ri,
  rri,
  SupportedMimeType,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { HIT_A_CAP_REASON } from '@cardstack/runtime-common/automation-runs';
import { DEFAULT_RESOLVE_MODEL } from '@cardstack/runtime-common/automation-resolve-models';
import { switchOnAutomation } from '@cardstack/runtime-common/automations';
import {
  addToCreditsLedger,
  getLedgerEntries,
  getUserByMatrixUserId,
} from '@cardstack/billing/billing-queries';
import {
  ROOMY_AUTOMATION_CAPS,
  automationFixture,
  createAutomationRunToken,
  insertAutomationModels,
  insertPlan,
  localCatalogRealm,
  insertProxyEndpoints,
  insertUser,
  setupPermissionedRealmCached,
  setupProcessPricing,
  setupSecretsKeyring,
  testPricing,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { startStubVendor, type StubVendor } from './helpers/stub-vendor.ts';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import { AllowedProxyDestinations } from '../lib/allowed-proxy-destinations.ts';
import { OPENROUTER_MODELS_REALM } from '../lib/ai-batch-estimate.ts';
import { OPENROUTER_CHAT_COMPLETIONS_URL } from '../lib/run-token-forward.ts';

// An automation run's calls are held to its automation card's declaration:
// a `callApi` for an operation the card doesn't declare is refused, and the
// run's `callApi` calls, the response bytes they read, its `resolve` calls
// and their AI spending are counted on the run row against the card's caps.
// A call past a cap is refused and ends the run. A `resolve` is billed to the
// person the run acts as, as an AI charge naming the run.

const realmURL = new URL('http://127.0.0.1:4444/automation-run-limits-test/');
const MODELS_REALM_URL = 'http://127.0.0.1:4444/openrouter/';
const VENDOR_PORT = 4541;
const VENDOR = `http://127.0.0.1:${VENDOR_PORT}`;
const OPERATIONS = SupportedMimeType.BoxelOperations;
const OWNER = '@limits-owner:localhost';
const REALM_USER = '@node-test_realm:localhost';
const FEED = { module: rri(`${realmURL.href}feed`), name: 'Feed' };
const MODEL = 'anthropic/claude-limits-test';
// A model with a listed price that the AI assistant doesn't offer.
const NOT_OFFERED_MODEL = 'anthropic/claude-not-offered';
// What the stubbed OpenRouter reports each generation cost: a whole number of
// credits, so its spend shows on the ledger.
const GENERATION_COST_USD = 0.003;

// Each automation's card, by its path in the realm.
const ROOMY = 'automation/roomy';
const TIGHT = 'automation/tight';
const NO_AI = 'automation/no-ai';
const SHARED = 'automation/shared';

const feedModule = `
  import { CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation, params } from "@cardstack/base/operations";

  export class Feed extends CardDef {
    @operation static latest = {
      base: 'callApi',
      url: '${VENDOR}/status/200',
    };

    @operation static large = {
      base: 'callApi',
      params: { bytes: StringField },
      url: '${VENDOR}/large',
      query: { bytes: params('bytes') },
    };

    @operation static slowLarge = {
      base: 'callApi',
      params: { bytes: StringField },
      url: '${VENDOR}/large',
      query: { bytes: params('bytes'), ms: '300' },
    };

    @operation static streamed = {
      base: 'callApi',
      params: { bytes: StringField },
      url: '${VENDOR}/gzip-bomb',
      query: { bytes: params('bytes') },
    };

    @operation static undeclared = {
      base: 'callApi',
      url: '${VENDOR}/status/200',
    };
  }
`;

module(basename(import.meta.filename), function (hooks) {
  setupCatalogTestSubset(hooks);

  let realm: Realm;
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;
  let virtualNetwork: VirtualNetwork;
  let vendor: StubVendor;

  hooks.before(async function () {
    vendor = await startStubVendor({ port: VENDOR_PORT });
  });
  hooks.after(async function () {
    await vendor.close();
  });

  hooks.beforeEach(function () {
    configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
  });
  hooks.afterEach(function () {
    resetOutbound();
    AllowedProxyDestinations.reset();
  });

  const declared = [
    { type: FEED, names: ['latest', 'large', 'slowLarge', 'streamed'] },
  ];

  // Proxy endpoints' keys are sealed as they are written.
  setupSecretsKeyring(hooks);

  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'feed.gts': feedModule,
      ...automationFixture({ operations: declared, path: ROOMY }),
      ...automationFixture({
        operations: declared,
        path: TIGHT,
        caps: { callApiCalls: 1, responseBytes: 200, resolveCalls: 1 },
      }),
      ...automationFixture({
        operations: declared,
        path: SHARED,
        caps: { callApiCalls: 5, responseBytes: 200, resolveCalls: 1 },
      }),
      ...automationFixture({
        operations: declared,
        path: NO_AI,
        caps: { aiCredits: 0 },
      }),
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter as PgAdapter;
      virtualNetwork = args.virtualNetwork;
      vendor.requests.length = 0;
    },
  });

  async function runOf(
    automation: string,
    { trigger }: { trigger?: string } = {},
  ) {
    return await createAutomationRunToken(dbAdapter, realm, OWNER, {
      automation,
      trigger,
    });
  }

  async function callApi(
    token: string,
    name: string,
    params: Record<string, unknown> = {},
  ) {
    let response = (await realm.handleAutomation(
      new Request(`${realmURL.href}_operations`, {
        method: 'POST',
        headers: {
          Accept: OPERATIONS,
          'Content-Type': OPERATIONS,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': name,
              data: { ...params, meta: { adoptsFrom: FEED } },
            },
          ],
        }),
      }),
    ))!;
    let text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }

  function errorOf(body: any) {
    return body.errors?.[0] ?? body['boxel:results']?.[0]?.error ?? body;
  }

  test('a run calls a declared operation within its caps, and its row counts the call and the bytes it read', async function (assert) {
    let { token, run } = await runOf(ROOMY);
    let answer = await callApi(token, 'latest');
    assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
    assert.strictEqual(vendor.requests.length, 1, 'the vendor was called');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'running');
    assert.strictEqual(row.callApiCalls, 1);
    assert.true(
      row.callApiResponseBytes > 0,
      `the response's ${row.callApiResponseBytes} bytes are counted`,
    );
  });

  test('a run is refused an operation its automation does not declare, and nothing is sent', async function (assert) {
    let { token, run } = await runOf(ROOMY);
    let answer = await callApi(token, 'undeclared');
    let error = errorOf(answer.body);
    assert.strictEqual(
      error.code,
      'operation-not-declared',
      JSON.stringify(answer.body),
    );
    assert.strictEqual(vendor.requests.length, 0, 'the vendor was not called');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'running', 'the run goes on');
    assert.strictEqual(row.callApiCalls, 0, 'a refused call is not counted');
  });

  test('a run of a card that is not indexed may call nothing', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let answer = await callApi(token, 'latest');
    assert.strictEqual(
      errorOf(answer.body).code,
      'operation-not-declared',
      JSON.stringify(answer.body),
    );
    assert.strictEqual(vendor.requests.length, 0);
  });

  test('a call past the callApiCalls cap is refused and ends the run', async function (assert) {
    let { token, run } = await runOf(TIGHT);
    let first = await callApi(token, 'latest');
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));

    let second = await callApi(token, 'latest');
    let error = errorOf(second.body);
    assert.strictEqual(
      error.code,
      'run-cap-reached',
      JSON.stringify(second.body),
    );
    assert.strictEqual(error.meta?.cap, 'callApiCalls');
    assert.strictEqual(vendor.requests.length, 1, 'only the first was sent');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'error');
    assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
    assert.true(
      row.errorMessage?.includes('callApiCalls'),
      `the run names the cap: ${row.errorMessage}`,
    );
    assert.strictEqual(row.callApiCalls, 1);

    let after = await callApi(token, 'latest');
    assert.strictEqual(after.status, 401, 'the ended run makes no more calls');
  });

  test('a response past the responseBytes cap is refused and ends the run', async function (assert) {
    let { token, run } = await runOf(TIGHT);
    let answer = await callApi(token, 'large', { bytes: '500' });
    let error = errorOf(answer.body);
    assert.strictEqual(
      error.code,
      'run-cap-reached',
      JSON.stringify(answer.body),
    );
    assert.strictEqual(error.meta?.cap, 'responseBytes');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'error');
    assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
    assert.true(row.errorMessage?.includes('responseBytes'));
    assert.strictEqual(
      row.callApiResponseBytes,
      0,
      'a response refused on its declared length was never read',
    );
  });

  test('a response within the responseBytes cap is read whole', async function (assert) {
    let { token, run } = await runOf(TIGHT);
    let answer = await callApi(token, 'large', { bytes: '150' });
    assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'running');
    assert.strictEqual(row.callApiResponseBytes, 150);
  });

  test('a streamed response the budget cuts off partway is counted as far as it was read, and ends the run', async function (assert) {
    let { token, run } = await runOf(TIGHT);
    let answer = await callApi(token, 'streamed', { bytes: '100000' });
    let error = errorOf(answer.body);
    assert.strictEqual(
      error.code,
      'run-cap-reached',
      JSON.stringify(answer.body),
    );
    assert.strictEqual(error.meta?.cap, 'responseBytes');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'error');
    assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
    assert.true(
      row.callApiResponseBytes > 200,
      `the bytes read up to the cut are counted: ${row.callApiResponseBytes}`,
    );
    assert.true(
      row.callApiResponseBytes < 100000,
      `the rest of the body was never read: ${row.callApiResponseBytes}`,
    );
  });

  test('calls a run has out at once share its responseBytes cap', async function (assert) {
    let { token, run } = await runOf(SHARED);
    // Each response fits the cap alone, and both are admitted before either
    // is read, so only the bytes counted as they are read can refuse one.
    let answers = await Promise.all([
      callApi(token, 'slowLarge', { bytes: '150' }),
      callApi(token, 'slowLarge', { bytes: '150' }),
    ]);
    assert.strictEqual(vendor.requests.length, 2, 'both calls were sent');
    let refused = answers.filter(
      (answer) => errorOf(answer.body).code === 'run-cap-reached',
    );
    assert.strictEqual(
      refused.length,
      1,
      `one response passes the cap: ${JSON.stringify(answers)}`,
    );
    assert.strictEqual(errorOf(refused[0]!.body).meta?.cap, 'responseBytes');

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'error');
    assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
    assert.strictEqual(
      row.callApiResponseBytes,
      300,
      'each byte read is counted once',
    );
  });

  test("a run is held to its automation's caps snapshot when the card's caps are higher", async function (assert) {
    let automationId = rri(`${realmURL.href}${ROOMY}`);
    // The payer agreed to one call a run; the card asks for far more.
    let switchedOn = await switchOnAutomation(
      dbAdapter,
      {
        automationId,
        realm: ri(realmURL.href),
        user: OWNER,
        declaration: {
          url: automationId,
          realmURL: realmURL.href,
          script: rri(`${realmURL.href}${ROOMY}-script.js`),
          triggers: [],
          operations: [],
          realms: [],
          caps: { ...ROOMY_AUTOMATION_CAPS, callApiCalls: 1 },
          params: {},
          batchedAI: false,
          batchDeadlineMinutes: 60,
        },
      },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    assert.true(switchedOn.ok, JSON.stringify(switchedOn));

    let { token, run } = await runOf(ROOMY);
    assert.strictEqual((await callApi(token, 'latest')).status, 200);
    let second = await callApi(token, 'latest');
    assert.strictEqual(errorOf(second.body).meta?.cap, 'callApiCalls');
    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
    assert.strictEqual(row.callApiCalls, 1);
  });

  module('resolve calls', function (hooks) {
    let fetchStub: sinon.SinonStub;
    let forwarded: string[];
    // What the stubbed OpenRouter answers.
    let upstreamAnswer: { status: number; body: unknown };

    hooks.beforeEach(async function () {
      if (!virtualNetwork.isRegisteredPrefix(OPENROUTER_MODELS_REALM)) {
        virtualNetwork.addRealmMapping(
          OPENROUTER_MODELS_REALM,
          MODELS_REALM_URL,
        );
      }
      await insertProxyEndpoints(dbAdapter, [
        {
          url: OPENROUTER_CHAT_COMPLETIONS_URL,
          apiKey: 'sk-or-v1-limits-9f2c4e7a1b3d5068',
          creditStrategy: 'openrouter',
          supportsStreaming: true,
        },
      ]);
      // The realm's permissions gave the owner a user row; it needs a plan and
      // credits to be billed for a forward.
      if (!(await getUserByMatrixUserId(dbAdapter, OWNER))) {
        await insertUser(dbAdapter, OWNER, 'cus_limits', 'limits@example.com');
      }
      await insertPlan(dbAdapter, 'Test Plan', 1000, 100, 'price_limits');
      let user = await getUserByMatrixUserId(dbAdapter, OWNER);
      await addToCreditsLedger(dbAdapter, {
        userId: user!.id,
        creditAmount: 1000,
        creditType: 'extra_credit',
        subscriptionCycleId: null,
      });
      await insertModelListing(MODEL, 0.000002, 0.00001);
      await insertModelListing(NOT_OFFERED_MODEL, 0.000002, 0.00001);
      await insertAutomationModels(dbAdapter, [MODEL]);

      forwarded = [];
      upstreamAnswer = {
        status: 200,
        body: {
          id: 'gen-limits-1',
          choices: [{ message: { content: '{}' } }],
          usage: { total_tokens: 20, cost: GENERATION_COST_USD },
        },
      };
      let realFetch = global.fetch;
      fetchStub = sinon
        .stub(global, 'fetch')
        .callsFake(
          async (input: string | URL | Request, init?: RequestInit) => {
            let url = input instanceof Request ? input.url : input.toString();
            if (url !== OPENROUTER_CHAT_COMPLETIONS_URL) {
              return await realFetch(input, init);
            }
            forwarded.push(String(init?.body ?? ''));
            return new Response(JSON.stringify(upstreamAnswer.body), {
              status: upstreamAnswer.status,
              headers: { 'content-type': 'application/json' },
            });
          },
        );
    });
    hooks.afterEach(function () {
      fetchStub.restore();
    });

    async function insertModelListing(
      modelId: string,
      promptUsd: number,
      completionUsd: number,
    ) {
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc)
         VALUES ($1, $2, 'instance', 1, $3, $4)`,
        {
          bind: [
            `${MODELS_REALM_URL}OpenRouterModel/${slugOf(modelId)}.json`,
            `${MODELS_REALM_URL}OpenRouterModel/${slugOf(modelId)}`,
            MODELS_REALM_URL,
            JSON.stringify({
              attributes: {
                modelId,
                contextLength: 8000,
                pricing: {
                  prompt: String(promptUsd),
                  completion: String(completionUsd),
                },
              },
            }),
          ],
        },
      );
    }

    function slugOf(modelId: string) {
      return modelId.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    }

    // The ledger entries charged for the run's AI requests.
    async function aiChargesOf(runId: string) {
      return await getLedgerEntries(dbAdapter, { runId, chargeKind: 'ai' });
    }

    async function resolve(token: string, model = MODEL) {
      return await request
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send({
          url: OPENROUTER_CHAT_COMPLETIONS_URL,
          method: 'POST',
          requestBody: JSON.stringify({
            model,
            max_tokens: 100,
            messages: [{ role: 'user', content: 'Summarize the feed' }],
          }),
        });
    }

    test('a resolve within the caps is forwarded, counted, and its AI cost settled on the run', async function (assert) {
      let { token, run } = await runOf(ROOMY);
      let response = await resolve(token);
      assert.strictEqual(response.status, 200, JSON.stringify(response.body));
      assert.strictEqual(forwarded.length, 1);

      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.state, 'running');
      assert.strictEqual(row.resolveCalls, 1);
      assert.strictEqual(row.aiCreditsReserved, 0, 'nothing is left reserved');
      assert.strictEqual(
        row.aiCreditsSpent,
        GENERATION_COST_USD * CREDITS_PER_USD,
        "the generation's cost is spent, not its reservation",
      );
    });

    test('a resolve is billed to the person the run acts as, as an AI charge naming the run and its realm', async function (assert) {
      let { token, run } = await runOf(ROOMY);
      let response = await resolve(token);
      assert.strictEqual(response.status, 200, JSON.stringify(response.body));

      let owner = (await getUserByMatrixUserId(dbAdapter, OWNER))!;
      let charges = await aiChargesOf(run.id);
      assert.deepEqual(
        charges.map(({ userId, chargeKind, realm, runId, creditAmount }) => ({
          userId,
          chargeKind,
          realm,
          runId,
          creditAmount,
        })),
        [
          {
            userId: owner.id,
            chargeKind: 'ai',
            realm: run.realm,
            runId: run.id,
            creditAmount: -GENERATION_COST_USD * CREDITS_PER_USD,
          },
        ],
        "the generation's cost is one AI charge to the run's person",
      );
    });

    test('a resolve the upstream answers with an error costs the run nothing', async function (assert) {
      upstreamAnswer = {
        status: 429,
        body: { error: { message: 'rate limited' } },
      };
      let { token, run } = await runOf(ROOMY);
      let response = await resolve(token);
      assert.strictEqual(response.status, 429, JSON.stringify(response.body));

      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.state, 'running');
      assert.strictEqual(
        row.resolveCalls,
        1,
        'the request was sent, so it counts',
      );
      assert.strictEqual(row.aiCreditsReserved, 0);
      assert.strictEqual(
        row.aiCreditsSpent,
        0,
        'an error is not charged to the cap',
      );
      assert.deepEqual(
        await aiChargesOf(run.id),
        [],
        'nothing is billed for an error',
      );
    });

    test('a resolve past the resolveCalls cap is refused and ends the run', async function (assert) {
      let { token, run } = await runOf(TIGHT);
      assert.strictEqual((await resolve(token)).status, 200);

      let second = await resolve(token);
      assert.strictEqual(second.status, 403, JSON.stringify(second.body));
      assert.strictEqual(forwarded.length, 1, 'only the first was forwarded');

      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.state, 'error');
      assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
      assert.true(row.errorMessage?.includes('resolveCalls'));
      assert.strictEqual(row.resolveCalls, 1);
      assert.strictEqual(
        row.aiCreditsReserved,
        0,
        "the refused request's reservation is released",
      );
      assert.deepEqual(
        (await aiChargesOf(run.id)).map((entry) => entry.creditAmount),
        [-GENERATION_COST_USD * CREDITS_PER_USD],
        'only the forwarded request is billed',
      );
    });

    test('a later pass of a run that waited on a batch counts its requests against the run’s resolveCalls cap, with what its earlier passes counted', async function (assert) {
      let { token, run } = await runOf(TIGHT);
      // The run's first pass sent its one request in a batch, which counted
      // against the cap, and the run waited on it: this is its next pass.
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = attempt, resolve_calls = 1 WHERE id = $1`,
        { bind: [run.id] },
      );

      let refused = await resolve(token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(forwarded.length, 0, 'nothing was forwarded');
      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.overlayBaseAttempt, run.attempt);
      assert.strictEqual(row.state, 'error');
      assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
      assert.strictEqual(row.resolveCalls, 1);
    });

    test('a run whose person loses direct write mid-run is refused its next resolve, which ends the run, and nothing is sent or billed', async function (assert) {
      let { token, run } = await runOf(ROOMY);
      assert.strictEqual((await resolve(token)).status, 200);
      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET write = false WHERE realm_url = $1 AND username = $2`,
        { bind: [realmURL.href, OWNER] },
      );

      let refused = await resolve(token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(forwarded.length, 1, 'only the first was forwarded');
      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.deepEqual(
        [row.state, row.errorReason],
        ['error', 'not-a-direct-writer'],
        'the refused resolve ended the run',
      );
      assert.strictEqual(row.resolveCalls, 1);
      assert.strictEqual(row.aiCreditsReserved, 0, 'nothing is reserved');
      assert.strictEqual(
        (await aiChargesOf(run.id)).length,
        1,
        'only the forwarded request is billed',
      );
    });

    test('a later pass of a run that waited on a batch, whose person loses direct write, is refused its next resolve, which puts the run back to waiting', async function (assert) {
      let { token, run } = await runOf(ROOMY);
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = attempt WHERE id = $1`,
        { bind: [run.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
        { bind: [run.id] },
      );
      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET write = false WHERE realm_url = $1 AND username = $2`,
        { bind: [realmURL.href, OWNER] },
      );

      let refused = await resolve(token);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(forwarded.length, 0, 'nothing was forwarded');
      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.deepEqual(
        [row.state, row.errorReason, row.overlayBaseAttempt],
        ['waiting', null, run.attempt],
        'the run waits with the base its batch left',
      );
    });

    test('a resolve past the aiCredits cap is refused and ends the run', async function (assert) {
      let { token, run } = await runOf(NO_AI);
      let response = await resolve(token);
      assert.strictEqual(response.status, 403, JSON.stringify(response.body));
      assert.strictEqual(forwarded.length, 0, 'nothing was forwarded');

      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.state, 'error');
      assert.strictEqual(row.errorReason, HIT_A_CAP_REASON);
      assert.true(row.errorMessage?.includes('aiCredits'));
      assert.strictEqual(
        row.resolveCalls,
        0,
        'a refused request is not counted',
      );
    });

    test('a bearer that only looks like a run token is refused before anything is read', async function (assert) {
      let payload = Buffer.from(JSON.stringify({ run: 1 })).toString(
        'base64url',
      );
      let response = await request
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer x.${payload}.y`)
        .send({
          url: 'https://not-allowlisted.example.com/',
          method: 'POST',
          requestBody: '{}',
        });
      assert.strictEqual(
        response.status,
        401,
        `refused as unauthenticated, not answered about the allowlist: ${response.text}`,
      );
      assert.strictEqual(forwarded.length, 0);
    });

    test('a resolve to a model the AI assistant does not offer is refused, naming the models it does, and nothing is sent or counted', async function (assert) {
      let { token, run } = await runOf(ROOMY);
      let response = await resolve(token, NOT_OFFERED_MODEL);
      assert.strictEqual(response.status, 422, JSON.stringify(response.body));
      let message = JSON.stringify(response.body);
      assert.true(message.includes(NOT_OFFERED_MODEL), message);
      assert.true(message.includes(MODEL), 'it lists the models offered');
      assert.strictEqual(forwarded.length, 0, 'nothing is sent');

      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.state, 'running', 'the run goes on');
      assert.strictEqual(row.resolveCalls, 0);
      assert.strictEqual(row.aiCreditsReserved, 0);
    });

    test('a resolve to a model the AI assistant offers is forwarded', async function (assert) {
      let { token } = await runOf(ROOMY);
      let response = await resolve(token, MODEL);
      assert.strictEqual(response.status, 200, JSON.stringify(response.body));
      assert.strictEqual(
        JSON.parse(forwarded[0]).model,
        MODEL,
        'the request goes to the model the script named',
      );
    });

    test("with the AI assistant's list of models unreadable, a run may ask only the default model", async function (assert) {
      await dbAdapter.execute(`DELETE FROM boxel_index WHERE file_alias = $1`, {
        bind: [`${localCatalogRealm}SystemCard/default`],
      });
      let { token } = await runOf(ROOMY);
      let response = await resolve(token, MODEL);
      assert.strictEqual(response.status, 503, JSON.stringify(response.body));
      assert.true(
        JSON.stringify(response.body).includes(DEFAULT_RESOLVE_MODEL),
        JSON.stringify(response.body),
      );
      assert.strictEqual(forwarded.length, 0);
    });

    test('a run may forward only a chat completion to OpenRouter', async function (assert) {
      let { token } = await runOf(ROOMY);
      let response = await request
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send({
          url: OPENROUTER_CHAT_COMPLETIONS_URL,
          method: 'POST',
          stream: true,
          requestBody: JSON.stringify({ model: MODEL, messages: [] }),
        });
      assert.strictEqual(response.status, 403, JSON.stringify(response.body));
      assert.strictEqual(forwarded.length, 0);
    });

    module('in a process with prices', function (hooks) {
      setupProcessPricing(hooks, 'automation-run-limits-test');

      test("a resolve's AI charge records the pricing version of the process that wrote it", async function (assert) {
        let { token, run } = await runOf(ROOMY);
        let response = await resolve(token);
        assert.strictEqual(response.status, 200, JSON.stringify(response.body));

        let charges = await aiChargesOf(run.id);
        assert.deepEqual(
          charges.map(({ chargeKind, runId, pricingVersion }) => ({
            chargeKind,
            runId,
            pricingVersion,
          })),
          [
            {
              chargeKind: 'ai',
              runId: run.id,
              pricingVersion: testPricing().version,
            },
          ],
          "the run's AI charge carries the realm server's pricing version",
        );
      });
    });
  });
});
