import QUnit from 'qunit';
const { module, test } = QUnit;
import sinon from 'sinon';
import { createHmac } from 'crypto';
import type { Test, SuperTest } from 'supertest';
import supertest from 'supertest';
import Koa from 'koa';
import Router from '@koa/router';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import fsExtra from 'fs-extra';
const { copySync, ensureDirSync } = fsExtra;
import {
  createAutomationRun,
  dropFinishedAIBatchRequests,
  getAIBatch,
  getAIBatchRequests,
  getAutomationRun,
  insertPermissions,
  listAIBatchesForRun,
  logger,
  recordAIBatch,
  ri,
  rri,
  startAutomationRunAttempt,
  finishAutomationRun,
  waitAutomationRun,
  type Job,
  type QueuePublisher,
  revokeUserSessions,
  VirtualNetwork,
  type AutomationRun,
  type DefinitionLookup,
  dbAdapterQuerier,
} from '@cardstack/runtime-common';
import {
  holdAutomationRunCredits,
  recordAutomationRunAdmitted,
  releaseAutomationRunCreditHold,
  type AutomationRunHeldCaps,
} from '@cardstack/runtime-common/automation-runs';
import {
  endCoveredCreditWaits,
  getAutomation,
  switchOnAutomation,
} from '@cardstack/runtime-common/automations';
import { MAX_RUN_BATCHES } from '@cardstack/runtime-common/automation-run-journal';
import {
  startDueWaitingRuns,
  startResumedWaitingRuns,
} from '@cardstack/runtime-common/ai-batch-waits';
import { pauseAutomation } from '@cardstack/runtime-common/automations';
import { automationTick } from '@cardstack/runtime-common/tasks/automation-tick';
import type { AutomationDeclaration } from '@cardstack/runtime-common/automation-declaration';
import {
  addToCreditsLedger,
  getUserByMatrixUserId,
  sumUpAvailableCredits,
  sumUpCreditsLedger,
} from '@cardstack/billing/billing-queries';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  fixtureDir,
  insertPlan,
  insertAutomationModels,
  insertProxyEndpoints,
  insertUser,
  realmSecretSeed,
  runTestRealmServer,
  setupDB,
  setupSecretsKeyring,
  setupTestDatabaseTemplate,
  setupProcessPricing,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { AllowedProxyDestinations } from '../lib/allowed-proxy-destinations.ts';
import { mintRunToken } from '../lib/run-token.ts';
import {
  aiHoldEstimate,
  buildEndCreditWaits,
} from '../lib/automation-spending.ts';
import { runCostCeiling } from '../lib/automation-estimate.ts';
import { currentPricing } from '../lib/pricing.ts';
import { outboundSettings } from '../lib/outbound/client.ts';
import { submitAIBatchCodec } from '../handlers/handle-ai-batches.ts';
import {
  INVALID_BATCH_RUN_TOKEN,
  submitAIBatch,
} from '../realm-procedures/procedures/ai-batches.ts';
import { serve } from '../realm-procedures/http.ts';
import { notARun, runTokenMiddleware } from '../middleware/index.ts';
import { setSecretOpenFailureSink } from '../lib/secrets-at-rest/index.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { OPENROUTER_MODELS_REALM } from '../lib/ai-batch-estimate.ts';
import {
  aiBatchSettlementFor,
  checkWaitingAIBatches,
} from '../lib/ai-batch-settle.ts';
import {
  AI_BATCH_CALLBACK_PATH,
  AI_BATCH_WEBHOOK_SECRET_NAME,
  aiBatchCallbackURL,
  callbackURLNamingSecret,
  describeCallbackSigningKey,
  describeSignatureRefusal,
  openRouterBatchSubmitBody,
  signingSecretFingerprint,
  verifyOpenRouterSignature,
} from '../lib/openrouter-batches.ts';
import {
  deletePlatformSecret,
  setPlatformSecret,
} from '../lib/platform-secrets.ts';

const SERVER_URL = 'http://127.0.0.1:4445/';
const MODELS_REALM_URL = `${SERVER_URL}openrouter/`;
const REALM_URL = `${SERVER_URL}payroll/`;
const REALM = ri(REALM_URL);
const AUTOMATION = rri(`${REALM_URL}Automation/nightly-sync`);
const OTHER_AUTOMATION = rri(`${REALM_URL}Automation/weekly-report`);
const PAYER = '@payer:localhost';

const MODEL = 'anthropic/claude-test';
// The model's listed price, and its batch listing at half of it, in USD per
// token, as OpenRouter lists them.
const PROMPT_USD = 0.000002;
const COMPLETION_USD = 0.00001;
const BATCH_PROMPT_USD = 0.000001;
const BATCH_COMPLETION_USD = 0.000005;

const SYSTEM_KEY = 'sk-or-v1-batches-3a7c91e0d2f4b685';

function declaration(
  automationId = AUTOMATION,
  batchedAI = true,
  aiCredits = 100,
  resolveCalls = 5,
): AutomationDeclaration {
  return {
    url: automationId,
    realmURL: REALM_URL,
    script: rri(`${REALM_URL}scripts/nightly-sync.js`),
    triggers: [
      {
        kind: 'cron',
        label: 'daily',
        expression: '30 5 * * *',
        timeZone: 'America/Chicago',
      },
    ],
    operations: [],
    realms: [],
    caps: {
      callApiCalls: 20,
      responseBytes: 1_000_000,
      resolveCalls,
      aiCredits,
      writes: 50,
      seconds: 300,
      dailyCredits: 100,
      monthlyCredits: 2_000,
    },
    params: {},
    batchedAI,
    batchDeadlineMinutes: 60,
  };
}

function chatBody(content: string) {
  return { messages: [{ role: 'user', content }], max_tokens: 100 };
}

// What one request costs at most at the given rates: its body's bytes as
// input tokens, and its 100-token output limit.
function requestCeilingUsd(
  body: Record<string, unknown>,
  promptUsd: number,
  completionUsd: number,
): number {
  let bytes = new TextEncoder().encode(
    JSON.stringify({ ...body, model: MODEL }),
  ).length;
  return bytes * promptUsd + 100 * completionUsd;
}

module(basename(import.meta.filename), function () {
  module('the batch path for OpenRouter batches', function (hooks) {
    let testRealmHttpServer: Server;
    let testRealm: any;
    let dbAdapter: any;
    let request: SuperTest<Test>;
    let virtualNetwork: VirtualNetwork = createVirtualNetwork();
    virtualNetwork.addRealmMapping(OPENROUTER_MODELS_REALM, MODELS_REALM_URL);

    // What the stubbed OpenRouter received, and what it answers next.
    let sent: { url: string; method: string; body: string; auth: string }[];
    let fetchStub: sinon.SinonStub;
    let submitAnswer: { status: number; body: unknown } | 'network-error';
    // Runs as each submit is sent, before OpenRouter's answer.
    let onSubmitSent: (() => Promise<void>) | undefined;
    // How many submit records the realm server held as each submit was sent.
    let submitRecordsAtSend: number[];
    let statusAnswer: { status: number; body: unknown };
    // Answers for the next status reads, in order, before `statusAnswer`.
    let statusQueue: { status: number; body: unknown }[];
    // The queue the realm server publishes to.
    let queuePublisher: QueuePublisher;
    // `AI_BATCH_SUBMITS_ENABLED` as the test found it.
    let submitsEnabled: string | undefined;

    async function startRealmServer(
      dbAdapter: any,
      publisher: any,
      runner: any,
    ) {
      if (testRealm) {
        virtualNetwork.unmount(testRealm.handle);
      }
      let dir = dirSync();
      let testRealmDir = join(dir.name, 'realm_server_ai_batches', 'test');
      ensureDirSync(testRealmDir);
      copySync(fixtureDir('simple'), testRealmDir);
      ({ testRealm, testRealmHttpServer } = await runTestRealmServer({
        virtualNetwork,
        testRealmDir,
        realmsRootPath: join(dir.name, 'realm_server_ai_batches'),
        realmURL: new URL(`${SERVER_URL}test/`),
        dbAdapter,
        publisher,
        runner,
        matrixURL: new URL('http://localhost:8008'),
      }));
      request = supertest(testRealmHttpServer);
    }

    async function stopRealmServer() {
      AllowedProxyDestinations.reset();
      await closeServer(testRealmHttpServer);
    }

    let templateDatabase = setupTestDatabaseTemplate(hooks, {
      key: import.meta.filename,
      build: async ({ dbAdapter, publisher, runner }) => {
        await startRealmServer(dbAdapter, publisher, runner);
        return stopRealmServer;
      },
    });

    setupSecretsKeyring(hooks);

    setupProcessPricing(hooks, 'ai-batches-test');

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        queuePublisher = publisher;
        submitsEnabled = process.env.AI_BATCH_SUBMITS_ENABLED;
        process.env.AI_BATCH_SUBMITS_ENABLED = 'true';
        await insertProxyEndpoints(dbAdapter, [
          {
            url: 'https://openrouter.ai/api/v1/batches',
            apiKey: SYSTEM_KEY,
            creditStrategy: 'no-credit',
            supportsStreaming: false,
          },
          {
            url: 'https://openrouter.ai/api/v1/',
            apiKey: 'sk-or-v1-chat-0b9d2e5f71c3a846',
            creditStrategy: 'openrouter',
            supportsStreaming: true,
          },
        ]);
        await startRealmServer(dbAdapter, publisher, runner);

        await insertUser(dbAdapter, PAYER, 'cus_payer', 'payer@example.com');
        await insertPlan(dbAdapter, 'Test Plan', 1000, 100, 'price_test');
        await insertPermissions(dbAdapter, new URL(REALM_URL), {
          [PAYER]: ['read', 'write', 'realm-owner'],
        });
        await insertModelListing(MODEL, PROMPT_USD, COMPLETION_USD);
        await insertModelListing(
          `${MODEL}:batch`,
          BATCH_PROMPT_USD,
          BATCH_COMPLETION_USD,
        );
        await insertAutomationModels(dbAdapter, [MODEL]);

        sent = [];
        onSubmitSent = undefined;
        submitRecordsAtSend = [];
        statusQueue = [];
        submitAnswer = {
          status: 202,
          body: {
            id: 'batch_123',
            object: 'batch',
            endpoint: '/v1/chat/completions',
            model: MODEL,
            completion_window: '24h',
            status: 'validating',
            created_at: 1782097200,
            finalized_at: null,
            expires_at: 1782183600,
            request_counts: { total: 2, completed: 0, failed: 0 },
            usage: null,
            results: null,
            error: null,
          },
        };
        statusAnswer = {
          status: 200,
          body: {
            id: 'batch_123',
            object: 'batch',
            status: 'in_progress',
            expires_at: 1782183600,
            request_counts: { total: 2, completed: 1, failed: 0 },
            usage: null,
            results: null,
          },
        };
        fetchStub = sinon
          .stub(global, 'fetch')
          .callsFake(
            async (input: string | URL | Request, init?: RequestInit) => {
              let url = input instanceof Request ? input.url : input.toString();
              let method =
                init?.method ??
                (input instanceof Request ? input.method : 'GET');
              let headers = new Headers(
                init?.headers ??
                  (input instanceof Request ? input.headers : undefined),
              );
              let body =
                init?.body != null
                  ? String(init.body)
                  : input instanceof Request
                    ? await input.text()
                    : '';
              sent.push({
                url,
                method,
                body,
                auth: headers.get('authorization') ?? '',
              });
              if (method === 'POST') {
                submitRecordsAtSend.push((await submitRecords()).length);
                await onSubmitSent?.();
              }
              let answer =
                method === 'POST'
                  ? submitAnswer
                  : (statusQueue.shift() ?? statusAnswer);
              if (answer === 'network-error') {
                throw new TypeError('fetch failed');
              }
              return new Response(JSON.stringify(answer.body), {
                status: answer.status,
                headers: { 'content-type': 'application/json' },
              });
            },
          );
      },
      afterEach: async () => {
        if (submitsEnabled === undefined) {
          delete process.env.AI_BATCH_SUBMITS_ENABLED;
        } else {
          process.env.AI_BATCH_SUBMITS_ENABLED = submitsEnabled;
        }
        fetchStub.restore();
        await stopRealmServer();
      },
    });

    // An indexed OpenRouter model card, as the model sync writes it.
    async function insertModelListing(
      modelId: string,
      promptUsd: number,
      completionUsd: number,
    ) {
      let slug = modelId.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      let url = `${MODELS_REALM_URL}OpenRouterModel/${slug}.json`;
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc)
         VALUES ($1, $2, 'instance', 1, $3, $4)`,
        {
          bind: [
            url,
            url.replace(/\.json$/, ''),
            MODELS_REALM_URL,
            JSON.stringify({
              type: 'card',
              attributes: {
                modelId,
                contextLength: 200_000,
                pricing: {
                  prompt: String(promptUsd),
                  completion: String(completionUsd),
                  request: null,
                },
              },
            }),
          ],
        },
      );
    }

    async function switchOn(
      automationId = AUTOMATION,
      batchedAI = true,
      aiCredits = 100,
      resolveCalls = 5,
    ) {
      let result = await switchOnAutomation(
        dbAdapter,
        {
          automationId,
          realm: REALM,
          user: PAYER,
          declaration: declaration(
            automationId,
            batchedAI,
            aiCredits,
            resolveCalls,
          ),
        },
        { matrixServerName: 'localhost', virtualNetwork: new VirtualNetwork() },
      );
      if (!result.ok) {
        throw new Error(`expected switch-on, got ${result.reason}`);
      }
    }

    // A run of the automation that an attempt has started, and its token.
    async function runningRun(
      automationId = AUTOMATION,
      slot = '2026-11-11T11:30:00.000Z',
      { dryRun = false }: { dryRun?: boolean } = {},
    ): Promise<{ run: AutomationRun; token: string }> {
      let pending = await createAutomationRun(dbAdapter, {
        automationId,
        realm: REALM,
        trigger: dryRun ? 'manual' : 'daily',
        slot,
        actsAs: PAYER,
        dryRun,
      });
      let started = await startAutomationRunAttempt(dbAdapter, pending.id, 1);
      if (started.kind !== 'run') {
        throw new Error(`expected the attempt to run, got ${started.kind}`);
      }
      let token = mintRunToken({
        realmSecretSeed,
        run: started.run,
        realmURL: REALM_URL,
        readRealms: [],
        writesCap: 10,
        realmServerURL: SERVER_URL,
        timeLimitSeconds: 600,
      });
      return { run: started.run, token };
    }

    // The run's journal a pass's batch carries: a read the pass made, then
    // each request of the batch, which the batch's answer fills in.
    function journalFor(requests: { customId: string }[]) {
      return [
        { method: 'fs.readText', args: '["cursor.txt"]', value: '"page-1"' },
        ...requests.map(({ customId }) => ({
          method: 'resolve',
          args: JSON.stringify([{ ticket: customId }]),
          customId,
        })),
      ];
    }

    // Submits `body`, with the journal of its requests when it carries none.
    function submit(token: string | undefined, body: unknown) {
      let req = request
        .post('/_ai-batches')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json');
      if (token) {
        req = req.set('Authorization', `Bearer ${token}`);
      }
      let payload = body as Record<string, unknown>;
      if (
        payload &&
        typeof payload === 'object' &&
        !('journal' in payload) &&
        Array.isArray(payload.requests)
      ) {
        payload = {
          ...payload,
          journal: journalFor(payload.requests as { customId: string }[]),
        };
      }
      return req.send(payload as object);
    }

    function twoRequests() {
      return {
        model: MODEL,
        deadlineSeconds: 3600,
        requests: [
          { customId: 'ticket-1', body: chatBody('Classify ticket one') },
          { customId: 'ticket-2', body: chatBody('Classify ticket two') },
        ],
      };
    }

    // The realm server's records of batch submits in flight, and whether each
    // was reported to Sentry.
    async function submitRecords() {
      return (await dbAdapter.execute(
        'SELECT reported_at IS NOT NULL AS reported FROM ai_batch_submits',
      )) as { reported: boolean }[];
    }

    async function payerCredits(): Promise<number> {
      let user = await getUserByMatrixUserId(dbAdapter, PAYER);
      return await sumUpCreditsLedger(dbAdapter, { userId: user!.id });
    }

    test('a submit is sent with the system key, recorded for the settle job, and charges nothing', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      let creditsBefore = await payerCredits();
      let submittedAt = Date.now();

      let response = await submit(token, twoRequests());

      assert.strictEqual(
        response.status,
        202,
        'OpenRouter’s status is passed on',
      );
      assert.strictEqual(response.body.id, 'batch_123');

      assert.strictEqual(sent.length, 1, 'one call went to OpenRouter');
      let [call] = sent;
      assert.strictEqual(call.url, 'https://openrouter.ai/api/v1/batches');
      assert.strictEqual(call.method, 'POST');
      assert.strictEqual(call.auth, `Bearer ${SYSTEM_KEY}`);
      let body = JSON.parse(call.body);
      assert.deepEqual(
        Object.keys(body),
        ['endpoint', 'model', 'completion_window', 'requests'],
        'the requests come last, as OpenRouter requires',
      );
      assert.strictEqual(body.endpoint, '/v1/chat/completions');
      assert.strictEqual(body.completion_window, '24h');
      assert.deepEqual(body.requests, [
        {
          custom_id: 'ticket-1',
          body: { ...chatBody('Classify ticket one'), model: MODEL },
        },
        {
          custom_id: 'ticket-2',
          body: { ...chatBody('Classify ticket two'), model: MODEL },
        },
      ]);

      let batch = await getAIBatch(dbAdapter, 'batch_123');
      assert.ok(batch, 'the batch is recorded');
      assert.strictEqual(batch!.runId, run.id);
      assert.strictEqual(batch!.actsAs, PAYER, 'billed to the run’s identity');
      assert.strictEqual(batch!.realm, REALM);
      assert.strictEqual(batch!.automationId, AUTOMATION);
      assert.strictEqual(batch!.model, MODEL);
      assert.strictEqual(batch!.requestCount, 2);
      assert.strictEqual(batch!.state, 'validating');
      assert.strictEqual(
        batch!.expiresAt,
        new Date(1782183600 * 1000).toISOString(),
      );
      let deadline = Date.parse(batch!.deadline);
      assert.ok(
        deadline >= submittedAt + 3600 * 1000,
        'the deadline is the script’s wait from the submit, no earlier',
      );
      assert.ok(
        deadline <= Date.now() + 3600 * 1000,
        'the deadline is the script’s wait from the submit, no later',
      );
      let expected =
        requestCeilingUsd(
          chatBody('Classify ticket one'),
          BATCH_PROMPT_USD,
          BATCH_COMPLETION_USD,
        ) +
        requestCeilingUsd(
          chatBody('Classify ticket two'),
          BATCH_PROMPT_USD,
          BATCH_COMPLETION_USD,
        );
      assert.ok(
        Math.abs(batch!.estimatedUsd - expected) < 1e-12,
        `the estimate is each request's worst case at the batch price (${batch!.estimatedUsd} vs ${expected})`,
      );

      assert.ok(
        batch!.runAIReservation,
        'the batch holds a reservation on the run’s AI cap',
      );
      let reservedCredits =
        ['Classify ticket one', 'Classify ticket two']
          .map(
            (text) =>
              requestCeilingUsd(
                chatBody(text),
                BATCH_PROMPT_USD,
                BATCH_COMPLETION_USD,
              ) + requestCeilingUsd(chatBody(text), PROMPT_USD, COMPLETION_USD),
          )
          .reduce((sum, usd) => sum + usd, 0) * 1000;
      let held = (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved;
      assert.ok(
        Math.abs(held - reservedCredits) < 1e-9,
        `the run holds its requests' worst case at the batch price and again at the listed price (${held} vs ${reservedCredits})`,
      );

      assert.strictEqual(
        await payerCredits(),
        creditsBefore,
        'nothing is charged at submit',
      );
      let [{ count }] = await dbAdapter.execute(
        `SELECT COUNT(*) AS count FROM credits_ledger WHERE batch_id = 'batch_123'`,
      );
      assert.strictEqual(Number(count), 0, 'no ledger entry names it');
      assert.deepEqual(
        submitRecordsAtSend,
        [1],
        'the submit was recorded before it was sent',
      );
      assert.deepEqual(
        await submitRecords(),
        [],
        'its record is dropped once the batch’s row is written',
      );
    });

    test('a model with no batch listing is estimated at its listed price', async function (assert) {
      await dbAdapter.execute(
        `DELETE FROM boxel_index WHERE pristine_doc->'attributes'->>'modelId' = $1`,
        { bind: [`${MODEL}:batch`] },
      );
      await switchOn();
      let { token } = await runningRun();

      let response = await submit(token, {
        model: MODEL,
        deadlineSeconds: 3600,
        requests: [{ customId: 'one', body: chatBody('Hello') }],
      });

      assert.strictEqual(response.status, 202);
      let batch = await getAIBatch(dbAdapter, 'batch_123');
      let expected = requestCeilingUsd(
        chatBody('Hello'),
        PROMPT_USD,
        COMPLETION_USD,
      );
      assert.ok(
        Math.abs(batch!.estimatedUsd - expected) < 1e-12,
        `priced at the model's own listing (${batch!.estimatedUsd} vs ${expected})`,
      );
    });

    test('a batch to a model the AI assistant does not offer is refused before anything is sent', async function (assert) {
      let notOffered = 'anthropic/claude-not-offered';
      await insertModelListing(notOffered, PROMPT_USD, COMPLETION_USD);
      await switchOn();
      let { token, run } = await runningRun();

      let response = await submit(token, {
        model: notOffered,
        deadlineSeconds: 3600,
        requests: [{ customId: 'one', body: chatBody('Hello') }],
      });
      assert.strictEqual(response.status, 422, JSON.stringify(response.body));
      let refusal: string = response.body.errors[0];
      assert.true(refusal.includes(notOffered), refusal);
      assert.true(refusal.includes(MODEL), 'it lists the models offered');
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      let row = (await getAutomationRun(dbAdapter, run.id))!;
      assert.strictEqual(row.resolveCalls, 0, 'nothing is counted');
      assert.strictEqual(row.aiCreditsReserved, 0, 'nothing is reserved');
    });

    test('a batch whose cost has no bound is refused before anything is sent', async function (assert) {
      await switchOn();
      let { token } = await runningRun();

      let unknownModel = await submit(token, {
        model: 'nobody/unlisted-model',
        deadlineSeconds: 3600,
        requests: [{ customId: 'one', body: chatBody('Hello') }],
      });
      assert.strictEqual(unknownModel.status, 422);
      assert.ok(
        unknownModel.body.errors[0].includes('no listed price'),
        unknownModel.body.errors[0],
      );

      let media = await submit(token, {
        model: MODEL,
        deadlineSeconds: 3600,
        requests: [
          {
            customId: 'one',
            body: {
              ...chatBody('Describe this'),
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'image_url',
                      image_url: { url: 'https://example.com/a.png' },
                    },
                  ],
                },
              ],
            },
          },
        ],
      });
      assert.strictEqual(media.status, 422);
      assert.ok(
        media.body.errors[0].startsWith('Request 1 of the batch'),
        media.body.errors[0],
      );

      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      let [{ count }] = await dbAdapter.execute(
        'SELECT COUNT(*) AS count FROM ai_batches',
      );
      assert.strictEqual(Number(count), 0, 'nothing is recorded');
    });

    test('a call without a run token is refused', async function (assert) {
      await switchOn();

      let none = await submit(undefined, twoRequests());
      assert.strictEqual(none.status, 401);

      let session = createRealmServerJWT(
        { user: PAYER, sessionRoom: 'test-session-room' },
        realmSecretSeed,
      );
      let interactive = await submit(session, twoRequests());
      assert.strictEqual(interactive.status, 403);
      assert.ok(
        interactive.body.errors[0].includes('only for automation runs'),
        interactive.body.errors[0],
      );

      let { run } = await runningRun();
      let forged = mintRunToken({
        realmSecretSeed: 'not the realm secret seed',
        run,
        realmURL: REALM_URL,
        readRealms: [],
        writesCap: 10,
        realmServerURL: SERVER_URL,
        timeLimitSeconds: 600,
      });
      let wrongKey = await submit(forged, twoRequests());
      assert.strictEqual(wrongKey.status, 401);

      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('a run of an automation that has not turned on batched AI is refused', async function (assert) {
      await switchOn(AUTOMATION, false);
      let { token } = await runningRun();

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes("hasn't turned on batched AI"),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('batch submits are on unless the realm server turns them off', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      delete process.env.AI_BATCH_SUBMITS_ENABLED;

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 202, response.text);
      assert.ok(
        await getAIBatch(dbAdapter, 'batch_123'),
        'the batch is recorded',
      );
    });

    test('a realm server that turns batch submits off refuses a submit, and still answers a status read', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      process.env.AI_BATCH_SUBMITS_ENABLED = 'false';

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes("Batched AI isn't turned on"),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      assert.deepEqual(
        await listAIBatchesForRun(dbAdapter, run.id),
        [],
        'nothing is recorded',
      );

      await recordAIBatch(dbAdapter, {
        batchId: 'batch_123',
        runId: run.id,
        actsAs: PAYER,
        realm: REALM,
        automationId: AUTOMATION,
        model: MODEL,
        requestCount: 2,
        estimatedUsd: 0.01,
        runAIReservation: 'reservation-1',
        reservedCredits: 2,
        deadline: new Date(Date.now() + 3_600_000),
        expiresAt: null,
        state: 'validating',
      });
      let status = await request
        .get('/_ai-batches/batch_123')
        .set('Accept', 'application/json')
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(status.status, 200, 'a status read is answered');
    });

    test('each request of a batch counts against the run’s AI request cap', async function (assert) {
      await switchOn(AUTOMATION, true, 100, 5);
      let { run, token } = await runningRun();

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 202);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.resolveCalls,
        2,
        'the two requests count as two AI requests',
      );
    });

    test('a run is refused another batch while an earlier one has had no pass read its answers, whichever attempt sends it', async function (assert) {
      await switchOn();
      let { token } = await runningRun();

      let first = await submit(token, twoRequests());
      assert.strictEqual(first.status, 202);
      let second = await submit(token, twoRequests());

      assert.strictEqual(second.status, 409);
      assert.ok(
        second.body.errors[0].includes('whose answers no pass has read yet'),
        second.body.errors[0],
      );
      assert.strictEqual(
        sent.filter((call) => call.method === 'POST').length,
        1,
        'one batch went to OpenRouter',
      );

      await dbAdapter.execute(
        `UPDATE ai_batches SET results_read_at = now() WHERE batch_id = 'batch_123'`,
      );
      let third = await submit(token, twoRequests());
      assert.strictEqual(
        third.status,
        202,
        'once a pass read its answers, the run may send another',
      );
    });

    test('a run submits at most its limit of batches', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      for (let index = 0; index < MAX_RUN_BATCHES; index++) {
        await recordAIBatch(dbAdapter, {
          batchId: `batch_earlier_${index}`,
          runId: run.id,
          actsAs: PAYER,
          realm: REALM,
          automationId: AUTOMATION,
          model: MODEL,
          requestCount: 1,
          estimatedUsd: 0,
          runAIReservation: `reservation-${index}`,
          reservedCredits: 0,
          deadline: new Date(Date.now() - 1000),
          expiresAt: null,
          state: 'completed',
        });
      }
      await dbAdapter.execute(
        `UPDATE ai_batches SET results_read_at = now() WHERE run_id = $1`,
        { bind: [run.id] },
      );

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 409);
      assert.ok(
        response.body.errors[0].includes(`at most ${MAX_RUN_BATCHES}`),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test("a submit keeps the run's journal for its next pass, and refuses one that doesn't wait on each request of the batch", async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();

      let missing = await submit(token, { ...twoRequests(), journal: null });
      assert.strictEqual(missing.status, 400, 'a batch carries a journal');
      let partial = await submit(token, {
        ...twoRequests(),
        journal: journalFor([{ customId: 'ticket-1' }]),
      });
      assert.strictEqual(
        partial.status,
        400,
        'the journal waits on every request of the batch',
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');

      let response = await submit(token, twoRequests());
      assert.strictEqual(response.status, 202, response.text);
      let [row] = await dbAdapter.execute(
        `SELECT entries FROM automation_run_journals WHERE run_id = $1`,
        { bind: [run.id] },
      );
      let entries =
        typeof row.entries === 'string' ? JSON.parse(row.entries) : row.entries;
      assert.deepEqual(entries, journalFor(twoRequests().requests));
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.overlayBaseAttempt,
        1,
        'the files the submitting attempt staged become the base the journal is replayed over, in the same step',
      );
    });

    test('a batch that would pass the run’s AI request cap ends the run at the cap, and nothing is sent', async function (assert) {
      await switchOn(AUTOMATION, true, 100, 1);
      let { run, token } = await runningRun();

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes('resolveCalls cap'),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      let ended = await getAutomationRun(dbAdapter, run.id);
      assert.strictEqual(ended?.state, 'error');
      assert.strictEqual(ended?.errorReason, 'hit-a-cap');
      assert.strictEqual(ended?.resolveCalls, 0, 'no request was counted');
      assert.strictEqual(
        ended?.aiCreditsReserved,
        0,
        'the batch’s reservation is released',
      );
    });

    test('a Preview is refused a submit, since it sends its batched requests at the normal price', async function (assert) {
      await switchOn();
      let { token } = await runningRun(AUTOMATION, undefined, {
        dryRun: true,
      });

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes('A Preview'),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('a run that has finished makes no batch calls', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'complete',
      );

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('a batch that would pass the run’s AI cap is refused before anything is sent', async function (assert) {
      // Each request's worst case at the listed price is about 1.2 credits,
      // and at the batch price about 0.6, so two of them, reserved at both,
      // pass a 3-credit cap that their listed price alone fits under.
      await switchOn(AUTOMATION, true, 3);
      let { run, token } = await runningRun();

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].startsWith(
          'This run will reach its AI spending limit of 3 Boxel credits. This batch of 2 requests could cost up to',
        ),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved,
        0,
        'nothing is reserved',
      );
    });

    // The per-run caps admission records for a run: the declaration's,
    // with `overrides` in place.
    function heldCaps(
      overrides: Partial<AutomationRunHeldCaps> = {},
    ): AutomationRunHeldCaps {
      return {
        callApiCalls: 20,
        responseBytes: 1_000_000,
        resolveCalls: 5,
        aiCredits: 100,
        writes: 50,
        seconds: 300,
        ...overrides,
      };
    }

    async function lowerSnapshot(aiCredits: number, resolveCalls: number) {
      await dbAdapter.execute(
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('aiCredits', $2::int, 'resolveCalls', $3::int) WHERE automation_id = $1`,
        { bind: [AUTOMATION, aiCredits, resolveCalls] },
      );
    }

    test('a batch is held to the AI request cap admission recorded for the run, below the caps snapshot', async function (assert) {
      await switchOn(AUTOMATION, true, 100, 5);
      let { run, token } = await runningRun();
      await recordAutomationRunAdmitted(
        dbAdapter,
        run.id,
        1,
        heldCaps({ resolveCalls: 1 }),
      );

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes('resolveCalls cap'),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.errorReason,
        'hit-a-cap',
      );
    });

    test('a batch is held to the AI credit cap admission recorded for the run, below the caps snapshot', async function (assert) {
      // Two requests reserve about 3.6 credits, within the snapshot's 100
      // and past the 3 the run was admitted under.
      await switchOn(AUTOMATION, true, 100, 5);
      let { run, token } = await runningRun();
      await recordAutomationRunAdmitted(
        dbAdapter,
        run.id,
        1,
        heldCaps({ aiCredits: 3 }),
      );

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].startsWith(
          'This run will reach its AI spending limit of 3 Boxel credits. This batch of 2 requests',
        ),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved,
        0,
        'nothing is reserved',
      );
    });

    test('a caps snapshot lowered after a run was admitted holds later runs, not that one', async function (assert) {
      await switchOn(AUTOMATION, true, 100, 5);
      let { run, token } = await runningRun();
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, heldCaps());
      await lowerSnapshot(4, 1);

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 202, response.body.errors?.[0]);
      assert.strictEqual(sent.length, 1, 'the batch went to OpenRouter');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.resolveCalls,
        2,
        'both requests count against the recorded cap of 5',
      );
    });

    test('a run with no recorded caps is held to the caps snapshot', async function (assert) {
      await switchOn(AUTOMATION, true, 100, 5);
      let { run, token } = await runningRun();
      await lowerSnapshot(100, 1);

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 403);
      assert.ok(
        response.body.errors[0].includes('resolveCalls cap'),
        response.body.errors[0],
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.heldCaps,
        null,
        'the run has no recorded caps',
      );
    });

    test('a batch OpenRouter refuses releases its reservation', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      submitAnswer = {
        status: 402,
        body: { error: { message: 'Insufficient balance.' } },
      };

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 402);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved,
        0,
      );
      assert.deepEqual(
        await submitRecords(),
        [],
        'a refused submit leaves no record',
      );
    });

    test('a 5xx answer to a submit is an unknown outcome: the reservation stays held', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      submitAnswer = { status: 524, body: { error: 'A timeout occurred' } };
      let before = Date.now();

      let response = await submit(token, twoRequests());
      let after = Date.now();

      assert.strictEqual(
        response.status,
        524,
        'OpenRouter’s answer is passed on',
      );
      let [{ count }] = await dbAdapter.execute(
        'SELECT COUNT(*) AS count FROM ai_batches',
      );
      assert.strictEqual(Number(count), 0, 'nothing is recorded');
      assert.ok(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved > 0,
        'the reservation stays held, since a batch may exist',
      );
      assert.deepEqual(
        await submitRecords(),
        [{ reported: true }],
        'its record says it was reported, so the settle job doesn’t report it again',
      );
      let [{ answer_by }] = (await dbAdapter.execute(
        'SELECT answer_by FROM ai_batch_submits',
      )) as { answer_by: string | Date }[];
      let timeout = outboundSettings().totalTimeoutMs;
      let answerBy = new Date(answer_by).getTime();
      assert.ok(
        answerBy >= before + timeout,
        'the record says when the submit stops waiting: the outbound total timeout from its send, no earlier',
      );
      assert.ok(
        answerBy <= after + timeout,
        'the record says when the submit stops waiting: the outbound total timeout from its send, no later',
      );
    });

    test('a submit whose outcome is unknown keeps its reservation, records no batch, and marks its submit reported', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      submitAnswer = 'network-error';

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 500);
      assert.strictEqual(sent.length, 1, 'the submit went out');
      let [{ count }] = await dbAdapter.execute(
        'SELECT COUNT(*) AS count FROM ai_batches',
      );
      assert.strictEqual(Number(count), 0, 'no batch is recorded');
      assert.ok(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved > 0,
        'the reservation stays held, since a batch may exist',
      );
      assert.deepEqual(
        await submitRecords(),
        [{ reported: true }],
        'its record says it was reported, so the settle job doesn’t report it again',
      );
    });

    test('a run token whose person’s sessions were revoked is refused', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await revokeUserSessions(dbAdapter, PAYER);
      // A revocation counts against tokens minted before it, by the second.
      await dbAdapter.execute(
        `UPDATE users SET sessions_revoked_at = sessions_revoked_at + 5 WHERE matrix_user_id = $1`,
        { bind: [PAYER] },
      );

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 401);
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('a scheduled first run whose batch the balance doesn’t cover ends for credits, and its automation waits until the balance covers what the run needed', async function (assert) {
      // Two requests of up to 50,000 output tokens, reserved at the batch and
      // the listed price: about 1,500 credits, past the 1,000-credit floor of
      // the minimum balance, so the minimum grows once the run records it.
      await switchOn(AUTOMATION, true, 10_000);
      let { run, token } = await runningRun();
      // A first run holds no AI (its automation has no history) and its
      // compute and network hold takes the payer's whole balance, so any AI
      // it reserves is past what the balance covers.
      await holdAutomationRunCredits(
        dbAdapter,
        run.id,
        1,
        Math.max(0, Math.floor(await payerCredits())),
        0,
      );
      let bigBody = (content: string) => ({
        ...chatBody(content),
        max_tokens: 50_000,
      });

      let refused = await submit(token, {
        model: MODEL,
        deadlineSeconds: 3600,
        requests: [
          { customId: 'ticket-1', body: bigBody('Classify ticket one') },
          { customId: 'ticket-2', body: bigBody('Classify ticket two') },
        ],
      });

      assert.strictEqual(refused.status, 403, refused.text);
      assert.ok(
        /Boxel ended the run\.$/.test(refused.body.errors[0]),
        refused.body.errors[0],
      );
      let row = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [row?.state, row?.errorReason, row?.aiCreditsReserved],
        ['error', 'insufficient-credits', 0],
        'the run ends for credits, with nothing reserved',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, AUTOMATION))?.state,
        'waiting-for-credits',
        'the automation waits for credits, as a refusal at admission leaves it',
      );
      let resolve = await request
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${token}`)
        .send({
          url: 'https://openrouter.ai/api/v1/chat/completions',
          method: 'POST',
          requestBody: JSON.stringify(chatBody('Classify ticket one')),
        });
      assert.deepEqual(
        [resolve.status, resolve.body.errors],
        [401, ['The automation run is not running']],
        "the ended run's token sends none of the batch's requests at the normal price",
      );
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');

      // As if a batch an earlier pass sent were still unsettled: ending the
      // run releases no reservation, and its need still counts.
      await dbAdapter.execute(
        'UPDATE automation_runs SET ai_credits_reserved = 5 WHERE id = $1',
        { bind: [run.id] },
      );

      // The minimum balance before the refusal, with no AI history, and
      // after it, holding what the refused run needed though it spent
      // nothing.
      let estimate = await aiHoldEstimate(
        dbAdapterQuerier(dbAdapter),
        AUTOMATION,
        10_000,
      );
      assert.ok(
        (estimate ?? 0) > 1_000,
        `the estimate holds what the run needed: ${estimate}`,
      );
      let pricing = currentPricing()!;
      let minimumWith = (aiCredits: number) =>
        Math.max(
          Math.ceil(
            runCostCeiling(
              { seconds: 300, responseBytes: 1_000_000, aiCredits },
              pricing,
            ).totalCredits,
          ),
          pricing.values.minimumBalanceFloorCredits,
        );
      let before = minimumWith(0);
      let after = minimumWith(estimate!);
      assert.ok(after > before, `${after} > ${before}`);

      // The ended run's hold is released, and the payer's balance is set to
      // what the old minimum needed: the tick leaves the wait.
      await releaseAutomationRunCreditHold(dbAdapter, run.id);
      let { id: payerId } = (await getUserByMatrixUserId(dbAdapter, PAYER))!;
      let topUp = async (credits: number) =>
        await addToCreditsLedger(dbAdapter, {
          userId: payerId,
          creditAmount: credits,
          creditType: 'extra_credit',
          subscriptionCycleId: null,
        });
      await topUp(before - (await sumUpAvailableCredits(dbAdapter, payerId)));
      let endWaits = () =>
        endCoveredCreditWaits(dbAdapter, buildEndCreditWaits({ dbAdapter }));
      await endWaits();
      assert.strictEqual(
        (await getAutomation(dbAdapter, AUTOMATION))?.state,
        'waiting-for-credits',
        'a balance that covers only the old minimum doesn’t end the wait',
      );

      await topUp(after - before);
      await endWaits();
      assert.strictEqual(
        (await getAutomation(dbAdapter, AUTOMATION))?.state,
        'active',
        'one that covers what the run needed does',
      );
    });

    test('a run whose person loses direct write mid-run is refused its next batch call, which ends the run', async function (assert) {
      await switchOn();
      let { token, run } = await runningRun();
      let submitted = await submit(token, twoRequests());
      assert.strictEqual(submitted.status, 202, submitted.text);
      let sentBefore = sent.length;
      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET write = false WHERE realm_url = $1 AND username = $2`,
        { bind: [REALM_URL, PAYER] },
      );

      let refused = await submit(token, twoRequests());
      assert.strictEqual(refused.status, 403, refused.text);
      let row = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [row?.state, row?.errorReason],
        ['error', 'not-a-direct-writer'],
        'the refused submit ended the run: its first pass has submitted a batch, but the run has never waited',
      );
      let status = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(
        status.status,
        403,
        `the ended run reads no batch: ${status.text}`,
      );
      assert.strictEqual(
        sent.length,
        sentBefore,
        'nothing more went to OpenRouter',
      );
    });

    test('a pause that lands during a first pass’s batch submit, which OpenRouter then refuses, cancels the pass, and it commits nothing', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun();
      onSubmitSent = async () => {
        await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: PAYER },
          {
            matrixServerName: 'localhost',
            virtualNetwork: new VirtualNetwork(),
          },
        );
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'running',
          'the pause leaves the pass running while its submit is in flight',
        );
      };
      submitAnswer = { status: 400, body: { error: 'bad batch' } };

      let response = await submit(token, twoRequests());

      assert.strictEqual(response.status, 400, response.text);
      let canceled = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [canceled?.state, canceled?.canceledBy, canceled?.committedAt ?? null],
        ['canceled', PAYER, null],
        'the pause cancels the pass once its submit leaves it nothing to wait on',
      );
    });

    test('a status read needs no batched AI opt-in, so a run can read a batch already paid for', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      await dbAdapter.execute(
        `UPDATE automations SET caps_snapshot = jsonb_set(caps_snapshot, '{batchedAI}', 'false') WHERE automation_id = $1`,
        { bind: [AUTOMATION] },
      );

      let refused = await submit(token, twoRequests());
      assert.strictEqual(refused.status, 403, 'a submit still needs it');

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body.status, 'in_progress');
    });

    test('a deadline over 24 hours is refused', async function (assert) {
      await switchOn();
      let { token } = await runningRun();

      let response = await submit(token, {
        ...twoRequests(),
        deadlineSeconds: 24 * 60 * 60 + 1,
      });

      assert.strictEqual(response.status, 400);
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('a batch OpenRouter refuses is not recorded', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      submitAnswer = {
        status: 402,
        body: {
          error: {
            message: 'The estimated batch cost exceeds the available balance.',
          },
        },
      };

      let response = await submit(token, twoRequests());

      assert.strictEqual(
        response.status,
        402,
        'OpenRouter’s refusal is passed on',
      );
      let [{ count }] = await dbAdapter.execute(
        'SELECT COUNT(*) AS count FROM ai_batches',
      );
      assert.strictEqual(Number(count), 0);
    });

    test('a status call returns OpenRouter’s state and records it', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      // Another run of the automation reads the batch too.
      let followUp = await runningRun(AUTOMATION, '2026-11-12T11:30:00.000Z');

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Accept', 'application/json')
        .set('Authorization', `Bearer ${followUp.token}`);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body.status, 'in_progress');
      assert.deepEqual(response.body.request_counts, {
        total: 2,
        completed: 1,
        failed: 0,
      });
      let call = sent[sent.length - 1];
      assert.strictEqual(
        call.url,
        'https://openrouter.ai/api/v1/batches/batch_123',
      );
      assert.strictEqual(call.method, 'GET');
      assert.strictEqual(call.auth, `Bearer ${SYSTEM_KEY}`);
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.state,
        'in_progress',
      );
    });

    test('a final status is kept when an older read arrives after it', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      statusAnswer = {
        status: 200,
        body: { id: 'batch_123', status: 'completed', expires_at: 1782183600 },
      };
      await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);
      statusAnswer = {
        status: 200,
        body: {
          id: 'batch_123',
          status: 'in_progress',
          expires_at: 1782183600,
        },
      };

      await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);

      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.state,
        'completed',
      );
    });

    test('a batch that ended before its deadline passes on its results', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      let finalizedAt = Math.floor(Date.now() / 1000) - 60;
      statusAnswer = {
        status: 200,
        body: {
          id: 'batch_123',
          status: 'completed',
          finalized_at: finalizedAt,
          results: [{ custom_id: 'ticket-1', response: { status_code: 200 } }],
        },
      };

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);

      assert.strictEqual(response.status, 200);
      assert.deepEqual(response.body.results, [
        { custom_id: 'ticket-1', response: { status_code: 200 } },
      ]);
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.finalizedAt,
        new Date(finalizedAt * 1000).toISOString(),
        "OpenRouter's time is recorded as when the batch ended",
      );
    });

    // Moves the batch's deadline into the past, as if the script's wait had
    // run out.
    async function deadlinePassed() {
      await dbAdapter.execute(
        `UPDATE ai_batches SET deadline = now() - interval '1 minute' WHERE batch_id = 'batch_123'`,
      );
    }

    function completedAnswer() {
      return {
        status: 200,
        body: {
          id: 'batch_123',
          status: 'completed',
          finalized_at: Math.floor(Date.now() / 1000),
          request_counts: { total: 2, completed: 2, failed: 0 },
          results: [{ custom_id: 'ticket-1', response: { status_code: 200 } }],
        },
      };
    }

    test('a batch a run found still open past its deadline has its results discarded once it ends', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      await deadlinePassed();
      // The run reads the batch still running, so it falls back to the normal
      // price.
      await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);
      assert.ok(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        'the batch is recorded as late',
      );
      statusAnswer = completedAnswer();

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body.status, 'completed');
      assert.strictEqual(
        response.body.results,
        null,
        'its results are withheld',
      );
      assert.deepEqual(
        response.body.request_counts,
        { total: 2, completed: 2, failed: 0 },
        'the rest of the batch is passed on',
      );
    });

    test('a batch that ended before a run read it past its deadline passes on its results', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());
      await deadlinePassed();
      statusAnswer = completedAnswer();

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);

      assert.strictEqual(response.status, 200);
      assert.deepEqual(
        response.body.results,
        [{ custom_id: 'ticket-1', response: { status_code: 200 } }],
        'the run that finds it ended uses its results',
      );
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        null,
        'the batch is not late',
      );
    });

    test('a batch read still open before its deadline is not late', async function (assert) {
      await switchOn();
      let { token } = await runningRun();
      await submit(token, twoRequests());

      await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${token}`);

      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        null,
      );
    });

    test('a run reads only its own automation’s batches', async function (assert) {
      await switchOn();
      await switchOn(OTHER_AUTOMATION);
      let { token } = await runningRun();
      await submit(token, twoRequests());
      let other = await runningRun(OTHER_AUTOMATION);
      let callsBefore = sent.length;

      let response = await request
        .get('/_ai-batches/batch_123')
        .set('Authorization', `Bearer ${other.token}`);

      assert.strictEqual(response.status, 404);
      assert.strictEqual(
        sent.length,
        callsBefore,
        'nothing went to OpenRouter',
      );
    });

    function readJournal(token: string) {
      return request
        .get('/_run-journal')
        .set('Accept', 'application/json')
        .set('Authorization', `Bearer ${token}`);
    }

    // A run that submitted `batch_123` in its `classify tickets` milestone,
    // and its token.
    async function submitted() {
      await switchOn();
      let { run, token } = await runningRun();
      let response = await submit(token, {
        ...twoRequests(),
        milestone: 'classify tickets',
      });
      if (response.status !== 202) {
        throw new Error(`expected a submit, got ${response.status}`);
      }
      return { run, token };
    }

    function completedWith(results: unknown[]) {
      return {
        status: 200,
        body: {
          id: 'batch_123',
          status: 'completed',
          finalized_at: Math.floor(Date.now() / 1000),
          request_counts: { total: 2, completed: 2, failed: 0 },
          results,
        },
      };
    }

    function chatAnswer(content: string) {
      return {
        status_code: 200,
        body: {
          model: MODEL,
          choices: [{ message: { content }, finish_reason: 'stop' }],
        },
      };
    }

    async function resultsRead() {
      return (await getAIBatch(dbAdapter, 'batch_123'))?.resultsReadAt;
    }

    test('a submit keeps the batch’s requests and the milestone its pass was in', async function (assert) {
      await submitted();

      let batch = await getAIBatch(dbAdapter, 'batch_123');
      assert.strictEqual(batch?.milestone, 'classify tickets');
      assert.deepEqual(
        await getAIBatchRequests(dbAdapter, 'batch_123'),
        twoRequests().requests.map(({ customId, body }) => ({
          customId,
          body: { ...body, model: MODEL },
        })),
        'each request is kept as it was sent, in its order',
      );
    });

    test('a milestone past the longest name a run milestone may have is refused', async function (assert) {
      await switchOn();
      let { token } = await runningRun();

      let response = await submit(token, {
        ...twoRequests(),
        milestone: 'm'.repeat(81),
      });

      assert.strictEqual(response.status, 400);
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });

    test('the journal of a run whose batch completed gives each request its result by its customId', async function (assert) {
      let { run, token } = await submitted();
      await deadlinePassed();
      statusAnswer = completedWith([
        {
          custom_id: 'ticket-2',
          response: null,
          error: { message: 'max_tokens is greater than the model limit' },
        },
        { custom_id: 'ticket-1', response: chatAnswer('{"label":"bug"}') },
      ]);

      let response = await readJournal(token);

      assert.strictEqual(response.status, 200, response.text);
      let read = response.body;
      assert.deepEqual(
        read.entries,
        journalFor(twoRequests().requests),
        'the journal the batch carried',
      );
      assert.strictEqual(read.batch.id, 'batch_123');
      assert.false(read.batch.late, 'the batch’s results are used');
      assert.strictEqual(read.batch.state, 'completed');
      let [first, second] = read.batch.requests;
      assert.strictEqual(first.customId, 'ticket-1');
      assert.deepEqual(
        first.answer,
        chatAnswer('{"label":"bug"}').body,
        'the first request gets its result, though it came second',
      );
      assert.deepEqual(first.body, {
        ...chatBody('Classify ticket one'),
        model: MODEL,
      });
      assert.true(
        /max_tokens is greater than the model limit/.test(second.error),
        'a request the batch failed keeps its error',
      );
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        null,
        'the batch is not late',
      );
      assert.ok(
        await resultsRead(),
        'the console reads the batch as completed',
      );
      let lines = await dbAdapter.execute(
        `SELECT message FROM automation_run_log WHERE run_id = $1`,
        { bind: [run.id] },
      );
      assert.true(
        lines.some((line: { message: string }) =>
          /completed, and the run picks up its 2 results/.test(line.message),
        ),
        'the run’s log says the batch completed',
      );
    });

    test('the journal of a run whose batch is still open past its deadline gives its requests to send at the normal price, the batch is late from then on, and keeps only its own worst case reserved', async function (assert) {
      let { run, token } = await submitted();
      await deadlinePassed();
      let reservedBefore = (await getAutomationRun(dbAdapter, run.id))!
        .aiCreditsReserved;

      let response = await readJournal(token);

      assert.strictEqual(response.status, 200, response.text);
      assert.true(response.body.batch.late, 'the answers are late');
      assert.strictEqual(response.body.batch.state, 'in_progress');
      assert.deepEqual(
        response.body.batch.requests,
        twoRequests().requests.map(({ customId, body }) => ({
          customId,
          body: { ...body, model: MODEL },
        })),
        'each request carries its body and no answer',
      );
      assert.ok(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        'the batch is late, so its results are never used',
      );
      let reservedAfter = (await getAutomationRun(dbAdapter, run.id))!
        .aiCreditsReserved;
      let batchCredits =
        (await getAIBatch(dbAdapter, 'batch_123'))!.estimatedUsd * 1000;
      assert.true(
        batchCredits < reservedBefore,
        'the batch reserved its fallback too',
      );
      assert.ok(
        Math.abs(reservedAfter - batchCredits) < 1e-9,
        `the batch keeps its own worst case at the batch price, what it can still be billed (${reservedAfter} of ${reservedBefore})`,
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.resolveCalls,
        0,
        'the batch gives back its requests’ count, which the pass counts again as it sends them',
      );

      statusAnswer = completedWith([
        { custom_id: 'ticket-1', response: chatAnswer('{"label":"bug"}') },
      ]);
      let again = await readJournal(token);
      assert.true(
        again.body.batch.late,
        'a batch that ends after it was found late still gives no results',
      );
      assert.strictEqual(again.body.batch.requests[0].answer, undefined);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved,
        reservedAfter,
        'a second read gives back nothing more',
      );
    });

    test('the journal of a run whose batch failed or expired gives its requests to send at the normal price', async function (assert) {
      let { token } = await submitted();
      for (let status of ['failed', 'expired']) {
        statusAnswer = {
          status: 200,
          body: { id: 'batch_123', status, results: null },
        };

        let response = await readJournal(token);

        assert.strictEqual(response.status, 200, response.text);
        assert.true(response.body.batch.late, `a batch that ${status} is late`);
        assert.strictEqual(response.body.batch.state, status);
        assert.strictEqual(response.body.batch.requests.length, 2);
        assert.ok(response.body.batch.requests[1].body);
      }
    });

    test('a batch OpenRouter no longer holds falls back to the normal price', async function (assert) {
      let { token } = await submitted();
      await deadlinePassed();
      statusAnswer = {
        status: 410,
        body: { error: { code: 410, message: 'Batch results have expired' } },
      };

      let gone = await readJournal(token);

      assert.strictEqual(gone.status, 200, gone.text);
      assert.true(gone.body.batch.late);
      assert.strictEqual(gone.body.batch.state, 'gone');
      assert.ok(gone.body.batch.requests[0].body);
    });

    test('a read OpenRouter fails is tried again, and a batch that then answers gives its results', async function (assert) {
      let { token } = await submitted();
      await deadlinePassed();
      let unavailable = { status: 502, body: { error: 'bad gateway' } };
      statusQueue = [unavailable, unavailable];
      statusAnswer = completedWith([
        { custom_id: 'ticket-1', response: chatAnswer('{"label":"bug"}') },
        { custom_id: 'ticket-2', response: chatAnswer('{"label":"idea"}') },
      ]);
      let readsBefore = sent.length;

      let response = await readJournal(token);

      assert.strictEqual(response.status, 200, response.text);
      assert.false(
        response.body.batch.late,
        'the third read gives the results',
      );
      assert.strictEqual(sent.length - readsBefore, 3, 'it read three times');
    });

    test('a completed batch that can’t be read is answered 503 for the tab to ask again, and gives its results once it can be read', async function (assert) {
      let { token } = await submitted();
      await deadlinePassed();
      await dbAdapter.execute(
        `UPDATE ai_batches SET state = 'completed' WHERE batch_id = 'batch_123'`,
      );
      statusAnswer = { status: 503, body: { error: 'unavailable' } };

      let again = await readJournal(token);
      assert.strictEqual(again.status, 503, again.text);
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        null,
        'nothing falls back: the batch’s results must be used',
      );
      assert.notOk(
        await resultsRead(),
        'a read that got no results records no results read',
      );

      statusAnswer = completedWith([
        { custom_id: 'ticket-1', response: chatAnswer('{"label":"bug"}') },
        { custom_id: 'ticket-2', response: chatAnswer('{"label":"idea"}') },
      ]);
      let after = await readJournal(token);
      assert.strictEqual(after.status, 200, after.text);
      assert.false(after.body.batch.late, 'the results are used once read');
      assert.ok(
        await resultsRead(),
        'the read that hands over the results records it, which the console reads the batch as completed from',
      );
    });

    test('the journal of a run whose batch is still being answered before its deadline answers 425, and nothing falls back', async function (assert) {
      let { run, token } = await submitted();
      let reservedBefore = (await getAutomationRun(dbAdapter, run.id))!
        .aiCreditsReserved;

      let response = await readJournal(token);

      assert.strictEqual(response.status, 425, response.text);
      assert.strictEqual(
        (await getAIBatch(dbAdapter, 'batch_123'))?.deadlineMissedAt,
        null,
        'the batch is not late',
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))!.aiCreditsReserved,
        reservedBefore,
        'the batch keeps its whole reservation',
      );
    });

    test('an open batch that can’t be read falls back at once', async function (assert) {
      let { token } = await submitted();
      await deadlinePassed();
      statusAnswer = { status: 503, body: { error: 'unavailable' } };

      let response = await readJournal(token);

      assert.strictEqual(response.status, 200, response.text);
      assert.true(response.body.batch.late);
      assert.strictEqual(response.body.batch.state, 'unread');
      assert.notOk(await resultsRead(), 'a fallback records no results read');
    });

    test('a run with no journal, or whose journal waits on no batch, reads no batch', async function (assert) {
      await switchOn();
      let { run, token } = await runningRun(
        AUTOMATION,
        '2026-11-12T11:30:00.000Z',
      );
      let callsBefore = sent.length;

      let none = await readJournal(token);
      assert.strictEqual(none.status, 404, 'a run that never waited has none');

      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars) VALUES ($1, $2::jsonb, 10)`,
        {
          bind: [
            run.id,
            JSON.stringify([
              { method: 'fs.readText', args: '["a"]', value: '"b"' },
            ]),
          ],
        },
      );
      let answered = await readJournal(token);
      assert.strictEqual(answered.status, 200, answered.text);
      assert.strictEqual(answered.body.batch, null);
      assert.strictEqual(
        sent.length,
        callsBefore,
        'nothing went to OpenRouter',
      );
    });

    test('a batch’s requests are dropped once its run has ended, and kept while it hasn’t', async function (assert) {
      let { run } = await submitted();

      await dropFinishedAIBatchRequests(dbAdapter);
      assert.ok(
        await getAIBatchRequests(dbAdapter, 'batch_123'),
        'a run that may go on may still send them',
      );

      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });
      await dropFinishedAIBatchRequests(dbAdapter);
      assert.strictEqual(
        await getAIBatchRequests(dbAdapter, 'batch_123'),
        undefined,
        'the run that ends drops them',
      );
    });

    module("OpenRouter's completion webhook", function (hooks) {
      const WEBHOOK_SECRET = 'whsec-or-batches-5d1e8a7c42b9f063';

      hooks.beforeEach(async function () {
        await setPlatformSecret(dbAdapter, {
          name: AI_BATCH_WEBHOOK_SECRET_NAME,
          value: WEBHOOK_SECRET,
          note: 'the batch webhook signing secret',
        });
      });

      // A run that submitted `batch_123` and then waits on it, as a pass
      // that sent its requests as a batch leaves it.
      async function waiting(): Promise<AutomationRun> {
        let { run } = await submitted();
        let waited = await waitAutomationRun(dbAdapter, run.id, 1, {
          runId: run.id,
          scheduledAt: '2026-11-11T11:30:00.000Z',
          dryRun: false,
        });
        if (!waited) {
          throw new Error('expected the run to wait on its batch');
        }
        return waited;
      }

      function signature(
        body: string,
        { secret = WEBHOOK_SECRET, at = Date.now() } = {},
      ) {
        let t = String(Math.floor(at / 1000));
        let v1 = createHmac('sha256', secret)
          .update(`${t},${body}`, 'utf8')
          .digest('hex');
        return `t=${t},v1=${v1}`;
      }

      function deliver(
        {
          type = 'batch.completed',
          batchId = 'batch_123',
          key,
          eventId = 'evt_7f3a',
        }: {
          type?: string;
          batchId?: string;
          key?: string;
          eventId?: string | null;
        } = {},
        sign: (body: string) => string = (body) => signature(body),
      ) {
        let idempotencyKey = key ?? `${batchId}-${type.replace('batch.', '')}`;
        let body = JSON.stringify({
          ...(eventId === null ? {} : { id: eventId }),
          object: 'event',
          type,
          created_at: Math.floor(Date.now() / 1000),
          data: { id: batchId },
        });
        return request
          .post(AI_BATCH_CALLBACK_PATH)
          .set('Content-Type', 'application/json')
          .set('X-OpenRouter-Signature', sign(body))
          .set('X-OpenRouter-Idempotency-Key', idempotencyKey)
          .send(body);
      }

      function completed() {
        return {
          status: 200,
          body: {
            id: 'batch_123',
            status: 'completed',
            finalized_at: Math.floor(Date.now() / 1000),
            request_counts: { total: 2, completed: 2, failed: 0 },
          },
        };
      }

      async function runJobs(run: AutomationRun) {
        return (await dbAdapter.execute(
          `SELECT id FROM jobs WHERE args->>'dedupeKey' = $1`,
          {
            bind: [`automation:${run.automationId}:${run.trigger}:${run.slot}`],
          },
        )) as { id: number }[];
      }

      async function gets() {
        return sent.filter(
          ({ method, url }) =>
            method === 'GET' && url.endsWith('/batches/batch_123'),
        ).length;
      }

      test("a signed delivery records the batch's final status and starts the run's next pass at once", async function (assert) {
        let run = await waiting();
        let jobsBefore = (await runJobs(run)).length;
        statusAnswer = completed();

        let response = await deliver();
        assert.strictEqual(response.status, 200, response.text);
        assert.deepEqual(response.body, {
          batchId: 'batch_123',
          state: 'completed',
          runStarted: true,
        });

        let batch = await getAIBatch(dbAdapter, 'batch_123');
        assert.strictEqual(batch?.state, 'completed', 'the status is recorded');
        assert.strictEqual(
          batch?.callbackKey,
          'evt_7f3a',
          "the event's id is recorded",
        );
        assert.notStrictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
          'the run goes on',
        );
        assert.strictEqual(
          (await runJobs(run)).length,
          jobsBefore + 1,
          "the run's own job is enqueued for its next pass",
        );
        let [line] = (await dbAdapter.execute(
          `SELECT message FROM automation_run_log WHERE run_id = $1 AND kind = 'trigger' ORDER BY seq DESC LIMIT 1`,
          { bind: [run.id] },
        )) as { message: string }[];
        assert.true(
          line?.message.startsWith(
            'Batch batch_123 of 2 AI requests completed',
          ),
          line?.message,
        );
      });

      test('a delivery whose signature does not verify is refused, and the run keeps waiting', async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        let readsBefore = await gets();

        for (let [why, sign] of [
          [
            'another secret',
            (body: string) => signature(body, { secret: 'whsec-other-0000' }),
          ],
          ['no v1', () => `t=${Math.floor(Date.now() / 1000)}`],
          [
            'signed too long ago',
            (body: string) =>
              signature(body, { at: Date.now() - 10 * 60 * 1000 }),
          ],
          [
            'a body other than the one signed',
            () =>
              signature('{"type":"batch.completed","data":{"id":"batch_999"}}'),
          ],
          ['no signature', () => ''],
        ] as [string, (body: string) => string][]) {
          let response = await deliver({}, sign);
          assert.strictEqual(response.status, 401, why);
        }

        assert.strictEqual(
          await gets(),
          readsBefore,
          'OpenRouter is not asked about the batch',
        );
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
        assert.strictEqual(
          (await getAIBatch(dbAdapter, 'batch_123'))?.callbackKey,
          null,
        );
      });

      test("a delivery byte for byte as OpenRouter sends it verifies through the server's whole middleware stack", async function (assert) {
        // The headers and body of a real OpenRouter delivery, re-signed with
        // the test secret at the current time. The body goes over the socket
        // as these exact bytes (supertest sends a string body as it is), so anything ahead of the route that reads or
        // rewrites the body makes the signature fail here.
        let at = Math.floor(Date.now() / 1000);
        let body = `{"id":"evt_1c296bf6c4f1d967982273bad5e87b17","object":"event","type":"batch.failed","created_at":${at},"data":{"id":"batch-1796185493-YQv7ptsYcW6yIxgcb4kB"}}`;
        let callbackLog = logger('ai-batch-callback');
        let logged: string[] = [];
        let record = (...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        };
        let info = sinon.stub(callbackLog, 'info').callsFake(record);
        let warn = sinon.stub(callbackLog, 'warn').callsFake(record);
        try {
          let response = await request
            .post(AI_BATCH_CALLBACK_PATH)
            .set('Content-Type', 'application/json')
            .set('User-Agent', 'Convoy/v26.2.1')
            .set(
              'X-OpenRouter-Idempotency-Key',
              'batch-1796185493-YQv7ptsYcW6yIxgcb4kB-failed',
            )
            .set(
              'X-Convoy-Idempotency-Key',
              'batch-1796185493-YQv7ptsYcW6yIxgcb4kB-failed',
            )
            .set('X-OpenRouter-Signature', signature(body, { at: at * 1000 }))
            .send(body);
          assert.strictEqual(
            response.status,
            404,
            `the signature verifies, and the batch has no record: ${response.text}`,
          );

          let refused = await request
            .post(AI_BATCH_CALLBACK_PATH)
            .set('Content-Type', 'application/json')
            .set(
              'X-OpenRouter-Signature',
              signature(body, { secret: 'whsec-other-0000', at: at * 1000 }),
            )
            .send(body);
          assert.strictEqual(refused.status, 401, refused.text);
        } finally {
          info.restore();
          warn.restore();
        }

        let bytes = Buffer.byteLength(body);
        assert.true(
          logged.includes(
            `a batch webhook's signature verified (body ${bytes} bytes, naming batch batch-1796185493-YQv7ptsYcW6yIxgcb4kB)`,
          ),
          logged.join('\n'),
        );
        assert.true(
          logged.includes(
            'a batch.failed webhook named batch batch-1796185493-YQv7ptsYcW6yIxgcb4kB, which has no record',
          ),
          logged.join('\n'),
        );
        let refusal = logged.find((line) =>
          line.startsWith(
            "refused a batch webhook whose signature doesn't verify: no v1 signature matches",
          ),
        );
        assert.ok(refusal, logged.join('\n'));
        assert.true(
          refusal?.endsWith(
            `; its callback URL names no signing key, so its batch was submitted to the bare URL, which OpenRouter signs with the secret it first saw that URL under (body ${bytes} bytes, naming batch batch-1796185493-YQv7ptsYcW6yIxgcb4kB)`,
          ),
          refusal,
        );
        assert.false(
          logged.some((line) => line.includes(WEBHOOK_SECRET)),
          'no line names the secret',
        );
      });

      test('a refused delivery logs which check failed, and a body that names no id-shaped batch names none', async function (assert) {
        let callbackLog = logger('ai-batch-callback');
        let logged: string[] = [];
        let warn = sinon
          .stub(callbackLog, 'warn')
          .callsFake((...args: unknown[]) => {
            logged.push(args.map(String).join(' '));
          });
        try {
          await deliver({}, () => '');
          await deliver({}, () => `t=${Math.floor(Date.now() / 1000)}`);
          await deliver({}, (body) =>
            signature(body, { at: Date.now() - 10 * 60 * 1000 }),
          );
          await deliver(
            { batchId: 'batch_1\nforged line', key: 'batch_1-completed' },
            () => '',
          );
        } finally {
          warn.restore();
        }
        let reasons = logged.map((line) =>
          line.replace(
            /^refused a batch webhook whose signature doesn't verify: /,
            '',
          ),
        );
        assert.strictEqual(reasons.length, 4, logged.join('\n'));
        assert.true(
          /^the delivery has no X-OpenRouter-Signature header \(body \d+ bytes, naming batch batch_123\)$/.test(
            reasons[0],
          ),
          reasons[0],
        );
        assert.true(
          /^its X-OpenRouter-Signature header lacks a numeric t= or a 64-hex-digit v1= \(body \d+ bytes, naming batch batch_123\)$/.test(
            reasons[1],
          ),
          reasons[1],
        );
        assert.true(
          /^it was signed 60\d s ago, past the 300 s tolerance \(body \d+ bytes, naming batch batch_123\)$/.test(
            reasons[2],
          ),
          reasons[2],
        );
        assert.true(
          /^the delivery has no X-OpenRouter-Signature header \(body \d+ bytes, naming batch \(none\)\)$/.test(
            reasons[3],
          ),
          `a batch id that could forge a log line isn't logged: ${reasons[3]}`,
        );
      });

      test('a repeat delivery is dropped by its idempotency key', async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        assert.strictEqual((await deliver()).status, 200);
        let readsAfterFirst = await gets();
        let jobsAfterFirst = (await runJobs(run)).length;

        let repeat = await deliver();
        assert.strictEqual(
          repeat.status,
          200,
          'OpenRouter stops delivering it',
        );
        assert.deepEqual(repeat.body, { batchId: 'batch_123', repeat: true });
        assert.strictEqual(
          await gets(),
          readsAfterFirst,
          'the repeat reads nothing from OpenRouter',
        );
        assert.strictEqual(
          (await runJobs(run)).length,
          jobsAfterFirst,
          'and enqueues nothing',
        );
      });

      test('a signed delivery replayed under another idempotency key is still a repeat, since its event id is signed', async function (assert) {
        await waiting();
        statusAnswer = completed();
        assert.strictEqual((await deliver()).status, 200);
        let readsAfterFirst = await gets();

        let replay = await deliver({ key: 'batch_123-replayed' });
        assert.strictEqual(replay.status, 200);
        assert.deepEqual(replay.body, { batchId: 'batch_123', repeat: true });
        assert.strictEqual(await gets(), readsAfterFirst, 'nothing is read');
      });

      test('a delivery whose event has no id is deduped by its idempotency key, and one with neither is ignored', async function (assert) {
        await waiting();
        statusAnswer = completed();
        assert.strictEqual((await deliver({ eventId: null })).status, 200);
        assert.strictEqual(
          (await getAIBatch(dbAdapter, 'batch_123'))?.callbackKey,
          'batch_123-completed',
        );
        let repeat = await deliver({ eventId: null });
        assert.true(repeat.body.repeat, 'the same key is a repeat');

        let neither = await deliver({ eventId: null, key: '' });
        assert.strictEqual(neither.status, 200);
        assert.deepEqual(neither.body, { ignored: true });
      });

      test('a delivery whose run fails to start is answered 500 and not recorded, and its redelivery starts the run', async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        let publish = sinon
          .stub(queuePublisher, 'publish')
          .rejects(new Error('the queue is down'));
        let failed;
        try {
          failed = await deliver();
        } finally {
          publish.restore();
        }
        assert.strictEqual(failed.status, 500, failed.text);
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
          'the run keeps waiting',
        );
        let batch = await getAIBatch(dbAdapter, 'batch_123');
        assert.strictEqual(batch?.state, 'completed', 'the status is recorded');
        assert.strictEqual(
          batch?.callbackKey,
          null,
          'the delivery is not taken as handled',
        );

        let redelivered = await deliver();
        assert.strictEqual(redelivered.status, 200, redelivered.text);
        assert.true(
          redelivered.body.runStarted,
          'the redelivery starts the run',
        );
      });

      test("a delivery that arrives before OpenRouter's GET shows the final status reads the batch again", async function (assert) {
        let run = await waiting();
        statusQueue = [statusAnswer];
        statusAnswer = completed();

        let response = await deliver();
        assert.strictEqual(response.status, 200, response.text);
        assert.true(response.body.runStarted);
        assert.notStrictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
      });

      test('a delivery for a batch OpenRouter still shows open is answered 503 for a redelivery, and the run keeps waiting', async function (assert) {
        let run = await waiting();

        let response = await deliver();
        assert.strictEqual(response.status, 503, response.text);
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
        assert.strictEqual(
          (await getAIBatch(dbAdapter, 'batch_123'))?.callbackKey,
          null,
          'the redelivery is not taken for a repeat',
        );
      });

      test('a delivery for a batch with no record is answered 404', async function (assert) {
        let response = await deliver({ batchId: 'batch_unknown' });
        assert.strictEqual(response.status, 404, response.text);
      });

      test('a callback URL names a signing secret by 8 hex digits of its SHA-256, and another secret makes another URL', async function (assert) {
        let base = 'https://app.boxel.ai/_ai-batch-callback';
        let named = callbackURLNamingSecret(base, WEBHOOK_SECRET);
        assert.strictEqual(
          named,
          `${base}?signing-key=${signingSecretFingerprint(WEBHOOK_SECRET)}`,
        );
        assert.true(
          /\?signing-key=[0-9a-f]{8}$/.test(named),
          'the URL names the secret by 8 hex digits',
        );
        assert.false(named.includes(WEBHOOK_SECRET), 'the URL holds no secret');
        assert.notStrictEqual(
          callbackURLNamingSecret(
            base,
            'whsec-or-batches-regenerated-91c4e02b',
          ),
          named,
          'another secret, another URL',
        );
        assert.strictEqual(
          callbackURLNamingSecret(base, undefined),
          base,
          'with no secret, the URL names none',
        );
      });

      // Submits two requests through the submit procedure served as a
      // deployed server, since the test server's URL is local and its
      // submits carry no callback URL. Answers the callback URL OpenRouter
      // was sent.
      const DEPLOYED_SERVER_URL = 'https://app.boxel.ai/';
      const DEPLOYED_CALLBACK_URL = 'https://app.boxel.ai/_ai-batch-callback';
      async function submitWithCallbackURL(
        assert: Assert,
      ): Promise<string | undefined> {
        let router = new Router();
        router.post(
          '/_ai-batches',
          runTokenMiddleware(realmSecretSeed, {
            invalid: INVALID_BATCH_RUN_TOKEN,
            otherwise: notARun,
          }),
          serve(
            submitAIBatch,
            {
              dbAdapter,
              // The test realm indexes no automation card, so the caps
              // snapshot answers for the opt-in.
              definitionLookup: {} as DefinitionLookup,
              virtualNetwork,
              matrixServerName: 'localhost',
              serverURL: DEPLOYED_SERVER_URL,
            },
            submitAIBatchCodec,
          ),
        );
        let app = new Koa();
        app.use(router.routes());
        await switchOn();
        let { token } = await runningRun();
        let payload = twoRequests();
        let response = await supertest(app.callback())
          .post('/_ai-batches')
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set('Authorization', `Bearer ${token}`)
          .send({ ...payload, journal: journalFor(payload.requests) });
        assert.strictEqual(response.status, 202, response.text);
        assert.strictEqual(sent.length, 1, 'one call went to OpenRouter');
        return JSON.parse(sent[0].body).callback_url;
      }

      test('a submit to OpenRouter carries a callback URL naming the stored signing secret', async function (assert) {
        assert.strictEqual(
          await submitWithCallbackURL(assert),
          callbackURLNamingSecret(DEPLOYED_CALLBACK_URL, WEBHOOK_SECRET),
        );
      });

      test('a submit with no stored signing secret carries the bare callback URL', async function (assert) {
        await deletePlatformSecret(dbAdapter, AI_BATCH_WEBHOOK_SECRET_NAME, {
          note: 'removing the batch webhook signing secret',
        });
        assert.strictEqual(
          await submitWithCallbackURL(assert),
          DEPLOYED_CALLBACK_URL,
        );
      });

      test('a submit whose signing secret does not open goes on with the bare callback URL, and warns', async function (assert) {
        // A sealed value moved to another name doesn't open.
        let moved = 'openrouter-batch-webhook-moved';
        await deletePlatformSecret(dbAdapter, AI_BATCH_WEBHOOK_SECRET_NAME, {
          note: 'removing the batch webhook signing secret',
        });
        await setPlatformSecret(dbAdapter, {
          name: moved,
          value: WEBHOOK_SECRET,
          note: 'a secret to move',
        });
        await dbAdapter.execute(
          `UPDATE platform_secrets SET name = $1 WHERE name = $2`,
          { bind: [AI_BATCH_WEBHOOK_SECRET_NAME, moved] },
        );
        setSecretOpenFailureSink(() => {});
        let callbackURL: string | undefined;
        let lines;
        try {
          lines = await logLinesDuring(['ai-batches'], async () => {
            callbackURL = await submitWithCallbackURL(assert);
          });
        } finally {
          setSecretOpenFailureSink(undefined);
        }
        assert.strictEqual(callbackURL, DEPLOYED_CALLBACK_URL);
        let warning = lines.find(
          (line) =>
            line.level === 'warn' &&
            line.message.startsWith(
              'could not read the batch webhook signing secret',
            ),
        );
        assert.ok(warning, lines.map((line) => line.message).join('\n'));
        assert.false(
          lines.some((line) => line.message.includes(WEBHOOK_SECRET)),
          'no line names the secret',
        );
      });

      test('a refusal notes a signing key only when the callback URL names a well-formed one or is a bare URL', async function (assert) {
        let other = signingSecretFingerprint(
          'whsec-or-batches-earlier-7d20c3aa',
        );
        assert.true(
          describeCallbackSigningKey(
            { 'signing-key': other },
            WEBHOOK_SECRET,
          ).startsWith(`; its callback URL names signing key ${other},`),
          'a key other than the stored secret’s',
        );
        assert.strictEqual(
          describeCallbackSigningKey(
            { 'signing-key': signingSecretFingerprint(WEBHOOK_SECRET) },
            WEBHOOK_SECRET,
          ),
          '',
          'the stored secret’s key',
        );
        assert.true(
          describeCallbackSigningKey({}, WEBHOOK_SECRET).startsWith(
            '; its callback URL names no signing key',
          ),
          'a bare URL',
        );
        for (let query of [
          { 'signing-key': 'zz' },
          { 'signing-key': `${other}\nrefused a batch webhook` },
          { 'signing-key': [other, signingSecretFingerprint(WEBHOOK_SECRET)] },
          { probe: '5f3a9c0e21b7' },
        ]) {
          assert.strictEqual(
            describeCallbackSigningKey(query, WEBHOOK_SECRET),
            '',
            JSON.stringify(query),
          );
        }
      });

      test('a delivery to a callback URL that names the stored secret verifies, and a refused one names the secret its batch was submitted under', async function (assert) {
        let callbackLog = logger('ai-batch-callback');
        let logged: string[] = [];
        let warn = sinon
          .stub(callbackLog, 'warn')
          .callsFake((...args: unknown[]) => {
            logged.push(args.map(String).join(' '));
          });
        let earlier = 'whsec-or-batches-earlier-7d20c3aa';
        let body = JSON.stringify({
          id: 'evt_9c41',
          object: 'event',
          type: 'batch.completed',
          created_at: Math.floor(Date.now() / 1000),
          data: { id: 'batch_unknown' },
        });
        let current;
        let stale;
        try {
          current = await request
            .post(
              `${AI_BATCH_CALLBACK_PATH}?signing-key=${signingSecretFingerprint(WEBHOOK_SECRET)}`,
            )
            .set('Content-Type', 'application/json')
            .set('X-OpenRouter-Signature', signature(body))
            .set('X-OpenRouter-Idempotency-Key', 'batch_unknown-completed')
            .send(body);
          stale = await request
            .post(
              `${AI_BATCH_CALLBACK_PATH}?signing-key=${signingSecretFingerprint(earlier)}`,
            )
            .set('Content-Type', 'application/json')
            .set('X-OpenRouter-Signature', signature(body, { secret: earlier }))
            .set('X-OpenRouter-Idempotency-Key', 'batch_unknown-completed')
            .send(body);
        } finally {
          warn.restore();
        }
        assert.strictEqual(
          current.status,
          404,
          `the signature verifies, and the batch has no record: ${current.text}`,
        );
        assert.strictEqual(stale.status, 401, stale.text);
        let refusal =
          logged.find((line) =>
            line.startsWith(
              "refused a batch webhook whose signature doesn't verify:",
            ),
          ) ?? '';
        assert.ok(refusal, logged.join('\n'));
        assert.strictEqual(
          logged.filter((line) => line.startsWith('refused')).length,
          1,
          'only the delivery signed with the earlier secret is refused',
        );
        assert.true(
          refusal.includes(
            `; its callback URL names signing key ${signingSecretFingerprint(earlier)}, and the stored secret's is ${signingSecretFingerprint(WEBHOOK_SECRET)}, so its batch was submitted while another secret was stored (body `,
          ),
          refusal,
        );
        assert.false(refusal.includes(earlier), 'the line names no secret');
        assert.false(
          refusal.includes(WEBHOOK_SECRET),
          'the line names no secret',
        );
      });

      test('a delivery is answered 503 while the signing secret is not set', async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        await deletePlatformSecret(dbAdapter, AI_BATCH_WEBHOOK_SECRET_NAME, {
          note: 'removing the batch webhook signing secret',
        });

        let response = await deliver();
        assert.strictEqual(response.status, 503, response.text);
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
      });

      test("a webhook that never arrives: the tick reads the waiting run's batch and starts its next pass", async function (assert) {
        let run = await waiting();
        statusAnswer = completed();

        let checked = await checkWaitingAIBatches(dbAdapter);
        assert.deepEqual(checked, { ended: 1, open: 0, failed: 0 });
        assert.strictEqual(
          (await getAIBatch(dbAdapter, 'batch_123'))?.state,
          'completed',
        );

        let published: unknown[] = [];
        let [pass, ...others] = await startDueWaitingRuns(dbAdapter, {
          queue: recordingQueue(published),
          virtualNetwork,
        });
        assert.strictEqual(others.length, 0);
        assert.strictEqual(pass?.kind, 'started');
        assert.strictEqual(pass?.runId, run.id);
        assert.strictEqual(published.length, 1, "the run's job is enqueued");
      });

      test("the tick task reads waiting runs' batches before it looks for due runs, and starts the run whose batch ended", async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        let published: unknown[] = [];
        let logged: string[] = [];
        let log = {
          info: (message: string) => logged.push(message),
          warn: (message: string) => logged.push(message),
          error: (message: string) => logged.push(message),
          debug: () => {},
        };
        let result = await automationTick({
          dbAdapter,
          queuePublisher: recordingQueue(published),
          virtualNetwork,
          definitionLookup: {},
          log,
          reportStatus: () => {},
          reportRealmEvent: () => {},
          aiBatchSettlement: aiBatchSettlementFor(dbAdapter),
        } as any)({ jobInfo: { jobId: 1, reservationId: 1 } } as any);

        assert.strictEqual(result.batchesEnded, 1, 'the batch read as ended');
        assert.strictEqual(result.passesStarted, 1, 'and its run went on');
        assert.strictEqual(published.length, 1, "the run's job is enqueued");
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'pending',
        );
        assert.true(
          logged.some((line) => line.includes(`run ${run.id}`)),
          logged.join('\n'),
        );
      });

      test("a read that hangs gives up at its timeout, the check stops at its budget, and the batch it couldn't read takes its turn behind the rest", async function (assert) {
        await waiting();
        fetchStub.callsFake(
          (_input: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(init.signal!.reason),
              );
            }),
        );
        let started = Date.now();
        let checked = await checkWaitingAIBatches(dbAdapter, {
          readTimeoutMs: 200,
          budgetMs: 1_000,
        });
        assert.true(
          Date.now() - started < 5_000,
          `the check ended in ${Date.now() - started} ms`,
        );
        assert.deepEqual(checked, { ended: 0, open: 0, failed: 1 });
        let [row] = (await dbAdapter.execute(
          `SELECT waiting_checked_at FROM ai_batches WHERE batch_id = 'batch_123'`,
        )) as { waiting_checked_at: string | null }[];
        assert.ok(
          row?.waiting_checked_at,
          'the attempt is recorded though the read failed',
        );
      });

      test('a delivery for a run whose automation is paused records the batch and leaves the run waiting for a resume', async function (assert) {
        let run = await waiting();
        statusAnswer = completed();
        let paused = await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: PAYER },
          {
            matrixServerName: 'localhost',
            virtualNetwork: new VirtualNetwork(),
          },
        );
        assert.true(paused.ok, 'the automation is paused');

        let response = await deliver();
        assert.strictEqual(response.status, 200, response.text);
        assert.false(response.body.runStarted, 'the run is not started');
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
        let batch = await getAIBatch(dbAdapter, 'batch_123');
        assert.strictEqual(batch?.state, 'completed');
        assert.strictEqual(
          batch?.callbackKey,
          'evt_7f3a',
          'the delivery is handled, so OpenRouter stops delivering it',
        );

        await dbAdapter.execute(
          `UPDATE automations SET state = 'active', pause_reason = NULL, paused_by = NULL, pause_problems = NULL WHERE automation_id = $1`,
          { bind: [AUTOMATION] },
        );
        let published: unknown[] = [];
        let [pass] = await startResumedWaitingRuns(dbAdapter, AUTOMATION, {
          queue: recordingQueue(published),
          virtualNetwork,
        });
        assert.strictEqual(
          pass?.kind,
          'started',
          'a resume starts it from the status the delivery recorded',
        );
      });

      test('a signed delivery that is not a batch event is answered 200 and ignored, since no redelivery could be acted on', async function (assert) {
        let run = await waiting();
        let readsBefore = await gets();
        let response = await deliver({ type: 'video.completed' });
        assert.strictEqual(response.status, 200, response.text);
        assert.deepEqual(response.body, { ignored: true });
        assert.strictEqual(await gets(), readsBefore);
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'waiting',
        );
      });

      test('a delivery body over the limit is refused before its signature is checked', async function (assert) {
        let response = await request
          .post(AI_BATCH_CALLBACK_PATH)
          .set('Content-Type', 'application/json')
          .set('X-OpenRouter-Signature', 't=1,v1=00')
          .set('X-OpenRouter-Idempotency-Key', 'batch_123-completed')
          .send(JSON.stringify({ pad: 'x'.repeat(70 * 1024) }));
        assert.strictEqual(response.status, 413, response.text);
      });

      test('the tick reads only open batches that runs wait on before their deadline', async function (assert) {
        let { run } = await submitted();
        assert.deepEqual(
          await checkWaitingAIBatches(dbAdapter),
          { ended: 0, open: 0, failed: 0 },
          'a running run’s batch is not read',
        );

        await waitAutomationRun(dbAdapter, run.id, 1, {
          runId: run.id,
          scheduledAt: '2026-11-11T11:30:00.000Z',
          dryRun: false,
        });
        assert.deepEqual(
          await checkWaitingAIBatches(dbAdapter),
          { ended: 0, open: 1, failed: 0 },
          'an open batch a run waits on is read',
        );
        assert.deepEqual(
          await checkWaitingAIBatches(dbAdapter, {
            now: new Date(Date.now() + 2 * 60 * 60 * 1000),
          }),
          { ended: 0, open: 0, failed: 0 },
          'a batch past its deadline is not: its run goes on at the deadline',
        );
      });
    });

    // A queue that keeps what it is asked to publish.
    function recordingQueue(published: unknown[] = []) {
      return {
        publish: async (args: unknown) => {
          published.push(args);
          return {
            id: published.length,
            done: new Promise(() => {}),
          } as unknown as Job<any>;
        },
        destroy: async () => {},
      } as unknown as QueuePublisher;
    }

    test('_request-forward refuses OpenRouter batch URLs', async function (assert) {
      let session = createRealmServerJWT(
        { user: PAYER, sessionRoom: 'test-session-room' },
        realmSecretSeed,
      );
      for (let url of [
        'https://openrouter.ai/api/v1/batches',
        'https://openrouter.ai/api/v1/batches/batch_123',
        'https://openrouter.ai/api/v1/%62atches',
        'https://openrouter.ai./api/v1/batches',
        'https://openrouter.ai/api/v1/batche%73/batch_123',
        'https://openrouter.ai/api/v1/%E0%A4%A',
      ]) {
        let response = await request
          .post('/_request-forward')
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set('Authorization', `Bearer ${session}`)
          .send({
            url,
            method: 'POST',
            requestBody: JSON.stringify(twoRequests()),
          });
        assert.strictEqual(response.status, 403, url);
        // The payer has no credits, so the per-call path would refuse with
        // a 403 too; the message says the batch guard refused it.
        assert.ok(
          response.body.errors[0].includes(
            'accepted only from automation runs',
          ),
          `${url}: ${response.body.errors[0]}`,
        );
      }
      assert.strictEqual(sent.length, 0, 'nothing went to OpenRouter');
    });
  });
  module('the completion webhook’s callback URL and signature', function () {
    test('a deployed HTTPS server submits with its callback URL, and a local one with none', function (assert) {
      assert.strictEqual(
        aiBatchCallbackURL('https://app.boxel.ai/'),
        'https://app.boxel.ai/_ai-batch-callback',
      );
      for (let local of [
        'http://localhost:4201/',
        'https://localhost:4201/',
        'https://host.realm.localhost/',
        'http://127.0.0.1:4445/',
        'http://app.boxel.ai/',
      ]) {
        assert.strictEqual(aiBatchCallbackURL(local), undefined, local);
      }
    });

    test('the callback URL comes before the requests in the submit body', function (assert) {
      let body = openRouterBatchSubmitBody({
        model: MODEL,
        requests: [{ customId: 'ticket-1', body: chatBody('one') }],
        callbackURL: 'https://app.boxel.ai/_ai-batch-callback',
      });
      let keys = Object.keys(JSON.parse(body));
      assert.deepEqual(keys, [
        'endpoint',
        'model',
        'completion_window',
        'callback_url',
        'requests',
      ]);
      assert.notOk(
        'callback_url' in
          JSON.parse(openRouterBatchSubmitBody({ model: MODEL, requests: [] })),
        'a submit with no callback URL carries none',
      );
    });

    test('a signature verifies over the timestamp, a comma and the raw body', function (assert) {
      let secret = 'whsec-or-batches-5d1e8a7c42b9f063';
      let rawBody = Buffer.from(
        '{"type":"batch.completed","data":{"id":"b1"}}',
      );
      let now = 1_790_000_000_000;
      let t = String(now / 1000);
      let v1 = createHmac('sha256', secret)
        .update(Buffer.concat([Buffer.from(`${t},`), rawBody]))
        .digest('hex');
      assert.deepEqual(
        verifyOpenRouterSignature({
          header: `t=${t},v1=${v1}`,
          rawBody,
          secret,
          now,
        }),
        { verified: true },
      );
      assert.deepEqual(
        verifyOpenRouterSignature({
          header: `t=${t},v1=${'0'.repeat(64)},v1=${v1}`,
          rawBody,
          secret,
          now,
        }),
        { verified: true },
        'any one of several v1 signatures is enough',
      );
      assert.deepEqual(
        verifyOpenRouterSignature({
          header: `t=${t},v1=${v1.slice(2)},v1=${v1}`,
          rawBody,
          secret,
          now,
        }),
        { verified: true },
        'a malformed v1 beside a good one is passed over',
      );
    });

    test('a refused signature names the check that failed', function (assert) {
      let secret = 'whsec-or-batches-5d1e8a7c42b9f063';
      let rawBody = Buffer.from(
        '{"type":"batch.completed","data":{"id":"b1"}}',
      );
      let now = 1_790_000_000_000;
      let t = String(now / 1000);
      let v1 = createHmac('sha256', secret)
        .update(Buffer.concat([Buffer.from(`${t},`), rawBody]))
        .digest('hex');
      let check = (header: string | undefined, body = rawBody, at = now) =>
        verifyOpenRouterSignature({ header, rawBody: body, secret, now: at });

      assert.deepEqual(check(`t=${t},v1=${v1}`, Buffer.alloc(0)), {
        verified: false,
        reason: 'empty-body',
      });
      assert.deepEqual(check(undefined), {
        verified: false,
        reason: 'no-header',
      });
      assert.deepEqual(
        check(`t=${t},v1=${v1.slice(2)}`),
        { verified: false, reason: 'malformed-header' },
        'a v1 that is not 64 hex digits',
      );
      assert.deepEqual(
        check(`v1=${v1}`),
        { verified: false, reason: 'malformed-header' },
        'no timestamp',
      );
      assert.deepEqual(
        check(`t=${t}`),
        { verified: false, reason: 'malformed-header' },
        'no v1',
      );
      assert.deepEqual(
        check(`t=${t},v1=${v1}`, rawBody, now + 6 * 60 * 1000),
        { verified: false, reason: 'stale', skewSeconds: 360 },
        'a signature over five minutes old',
      );
      assert.deepEqual(
        check(`t=${t},v1=${v1}`, rawBody, now - 7 * 60 * 1000),
        { verified: false, reason: 'stale', skewSeconds: -420 },
        'a signature over five minutes in the future',
      );
      assert.deepEqual(
        check(`t=${t},v1=${v1}`, Buffer.from(`${rawBody.toString()} `)),
        { verified: false, reason: 'mismatch' },
        'a body one byte longer than the one signed',
      );

      let stale = describeSignatureRefusal({
        verified: false,
        reason: 'stale',
        skewSeconds: 360,
      });
      assert.true(/signed 360 s ago/.test(stale), stale);
      let mismatch = describeSignatureRefusal({
        verified: false,
        reason: 'mismatch',
      });
      assert.false(mismatch.includes(secret), 'the secret is never described');
      assert.false(mismatch.includes(v1), 'nor the HMAC');
    });
  });
});
