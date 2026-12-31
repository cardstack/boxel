import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomBytes } from 'crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { Deferred, type RateLimitStore } from '@cardstack/runtime-common';
import {
  getStripeEventById,
  sumUpCreditsLedger,
} from '@cardstack/billing/billing-queries';
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  ServiceRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import type { Target } from '../../realm-procedures/clearance.ts';
import { execute } from '../../realm-procedures/server.ts';
import { readQueueStatus } from '../../realm-procedures/procedures/queue-status.ts';
import { validateSkills } from '../../realm-procedures/procedures/validate-skills.ts';
import {
  changeCodemodBatch,
  startCodemodBatch,
  startCodemodDryRuns,
} from '../../realm-procedures/procedures/codemod.ts';
import { releaseCodemodNotices } from '../../realm-procedures/procedures/codemod-notices.ts';
import {
  addSystemKey,
  deleteSystemKey,
  listSystemKeys,
  replaceSystemKey,
  setSystemKeyResponseCap,
  showSystemKey,
} from '../../realm-procedures/procedures/system-keys.ts';
import {
  readDataKeyStatus,
  startReseal,
} from '../../realm-procedures/procedures/data-keys.ts';
import { runPostDeployment } from '../../realm-procedures/procedures/post-deployment.ts';
import { runWorkerRequest } from '../../realm-procedures/procedures/worker-request.ts';
import { applyStripeEvent } from '../../realm-procedures/procedures/stripe-webhook.ts';
import { receiveWebhookDelivery } from '../../realm-procedures/procedures/webhook-delivery.ts';
import { boxelUIChecker } from '../../lib/boxel-ui-change-checker.ts';
import { reindexRequestPaths } from '../../lib/reindex-requests.ts';
import { readSecureOriginInfo } from '../../realm-procedures/procedures/secure-origin-info.ts';
import { readHostAppShell } from '../../realm-procedures/procedures/host-app-shell.ts';
import {
  recordClientTelemetry,
  type ClientTelemetryInput,
} from '../../realm-procedures/procedures/client-telemetry.ts';
import type { ServerProcedure } from '../../realm-procedures/procedure.ts';
import {
  installSecretsKeyring,
  resetSecretsAtRest,
} from '../../lib/secrets-at-rest/index.ts';
import { insertJob, insertUser, setupDB } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';
import { logLinesDuring } from '../helpers/log-capture.ts';

// ============================================================================
// The realm server's operator and service routes as procedures: no server is
// mounted and no request is sent. Each runs through `execute`, as its route
// runs it: Clear, then the work, over a host that holds only what the work
// reads.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;
const SERVER_TARGET: Target = { kind: 'server' };

const monitor: ServiceRequester = { kind: 'service', service: 'monitoring' };
const deploy: ServiceRequester = { kind: 'service', service: 'deploy' };
const worker: Requester = { kind: 'worker' };
const stripe: ServiceRequester = { kind: 'service', service: 'stripe' };
const webhookSender: ServiceRequester = {
  kind: 'service',
  service: 'webhook',
  webhook: { id: 'webhook-id', path: 'whk_path', owner: '@owner:localhost' },
};
function operator(scope: string): ServiceRequester {
  return { kind: 'service', service: 'operator', scope, issuedAt: ISSUED_AT };
}
function session(user = `@someone-${uuidv4()}:localhost`): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  // A realm-server procedure, whatever it reads, answers and admits.
  type AnyProcedure = ServerProcedure<any, any, any, any>;

  async function run<I, O>(
    procedure: AnyProcedure,
    requester: Requester,
    input: I,
    {
      target = SERVER_TARGET,
      host = {},
    }: { target?: Target; host?: Record<string, unknown> } = {},
  ): Promise<O | Refusal> {
    let executed = await execute(
      { ...clearedDepsFor(db, SERVER), ...host } as any,
      procedure,
      { requester, target, input: async () => input, transport: 'http' },
      noLimits,
    );
    return isRefusal(executed) ? executed : (executed.result as O);
  }

  async function result<O = any>(...args: Parameters<typeof run>): Promise<O> {
    let outcome = await run<unknown, O>(...args);
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.kind}: ${outcome.message}`);
    }
    return outcome;
  }

  test('each procedure admits only the service or worker job its route names, before it reads its input', async function (assert) {
    let routes: [string, AnyProcedure, Requester][] = [
      ['readQueueStatus', readQueueStatus, monitor],
      ['validateSkills', validateSkills, monitor],
      ['runPostDeployment', runPostDeployment, deploy],
      ['runWorkerRequest', runWorkerRequest, worker],
      ['applyStripeEvent', applyStripeEvent, stripe],
      ['receiveWebhookDelivery', receiveWebhookDelivery, webhookSender],
      ['listSystemKeys', listSystemKeys, operator('system-keys')],
      ['showSystemKey', showSystemKey, operator('system-keys')],
      ['addSystemKey', addSystemKey, operator('system-keys')],
      ['replaceSystemKey', replaceSystemKey, operator('system-keys')],
      ['deleteSystemKey', deleteSystemKey, operator('system-keys')],
      [
        'setSystemKeyResponseCap',
        setSystemKeyResponseCap,
        operator('system-keys'),
      ],
      ['readDataKeyStatus', readDataKeyStatus, operator('data-keys')],
      ['startReseal', startReseal, operator('data-keys')],
      ['startCodemodDryRuns', startCodemodDryRuns, operator('codemod')],
      ['startCodemodBatch', startCodemodBatch, operator('codemod')],
      ['changeCodemodBatch', changeCodemodBatch, operator('codemod')],
      ['releaseCodemodNotices', releaseCodemodNotices, operator('codemod')],
    ];
    let everyone: Requester[] = [
      monitor,
      deploy,
      worker,
      stripe,
      webhookSender,
      operator('system-keys'),
      operator('data-keys'),
      operator('codemod'),
      session(),
      { kind: 'anonymous' },
      { kind: 'unidentified' },
    ];
    for (let [name, procedure, admitted] of routes) {
      assert.strictEqual(procedure.descriptor.name, name);
      assert.strictEqual(procedure.descriptor.target, 'server', name);
      for (let requester of everyone) {
        if (JSON.stringify(requester) === JSON.stringify(admitted)) {
          continue;
        }
        let executed = await execute(
          clearedDepsFor(db, SERVER) as any,
          procedure,
          {
            requester,
            target: SERVER_TARGET,
            input: async () => {
              throw new Error(`${name} decoded its input for a refused call`);
            },
            transport: 'http',
          },
          noLimits,
        );
        assert.strictEqual(
          isRefusal(executed) ? executed.kind : 'admitted',
          'unauthenticated',
          `${name} refuses ${JSON.stringify(requester)}`,
        );
      }
    }
  });

  test('the queue status counts the jobs waiting, except the shadow index’s', async function (assert) {
    await insertJob(db, { job_type: 'test-job' });
    await insertJob(db, { job_type: 'test-job' });
    await insertJob(db, { job_type: 'shadow_index' });
    await insertJob(db, {
      job_type: 'test-job',
      status: 'resolved',
      finished_at: new Date().toISOString(),
    });
    assert.deepEqual(
      await result(readQueueStatus, monitor, {}, { host: { dbAdapter: db } }),
      { pending: 2 },
    );
  });

  test('skill validation refuses a call that names no realm, or one this server doesn’t hold', async function (assert) {
    let host = {
      // Never asked to render: each call is refused before it renders.
      prerenderer: {},
      reconciler: { lookupOrMount: async () => undefined },
      skillValidations: { cache: undefined, createPrerenderAuth: () => '' },
    };
    let missing = await run(
      validateSkills,
      monitor,
      { realm: undefined, refresh: false },
      { host },
    );
    assert.true(isRefusal(missing));
    assert.deepEqual((missing as Refusal).reason, { code: 'invalid-input' });
    assert.strictEqual(
      (missing as Refusal).message,
      'Request missing "realm" query param',
    );
    let elsewhere = await run(
      validateSkills,
      monitor,
      { realm: 'nobody/nothing', refresh: false },
      { host },
    );
    assert.strictEqual(
      (elsewhere as Refusal).message,
      `realm ${SERVER}nobody/nothing/ does not exist on this server`,
    );
  });

  test('a system key operator answers what a request asked for, or why it can’t', async function (assert) {
    let host = { dbAdapter: db };
    let call = { clientAddress: '10.0.0.1' };
    assert.deepEqual(
      await result(listSystemKeys, operator('system-keys'), {}, { host }),
      { status: 200, body: { keys: [] } },
    );
    let unknown = await result(
      showSystemKey,
      operator('system-keys'),
      { id: uuidv4() },
      { host },
    );
    assert.strictEqual(unknown.status, 404, 'an unknown key');
    assert.deepEqual(
      await result(
        addSystemKey,
        operator('system-keys'),
        { body: 'not json', ...call },
        { host },
      ),
      { status: 400, body: { errors: ['the body is not JSON'] } },
    );
    assert.deepEqual(
      await result(
        addSystemKey,
        operator('system-keys'),
        { body: undefined, ...call },
        { host },
      ),
      {
        status: 413,
        body: { errors: ['the body is larger than 65536 bytes'] },
      },
      'a body over the limit, which the codec stopped reading',
    );
  });

  test('a re-seal starts only for the data key the operator expects to be current', async function (assert) {
    let host = { dbAdapter: db };
    installSecretsKeyring({
      keys: [{ keyId: 'current', key: randomBytes(32) }],
      currentKeyId: 'current',
    });
    let unnamed = await result(
      startReseal,
      operator('data-keys'),
      { currentKeyId: null },
      { host },
    );
    assert.strictEqual(unnamed.status, 400);
    let other = await result(
      startReseal,
      operator('data-keys'),
      { currentKeyId: 'not-the-current-key' },
      { host },
    );
    assert.strictEqual(other.status, 409);
    resetSecretsAtRest();
  });

  test('the deploy’s hook clears definitions and queues one full reindex for a new reindex request, then never again for it', async function (assert) {
    let dir = mkdtempSync(join(tmpdir(), 'reindex-requests-'));
    let originalPaths = { ...reindexRequestPaths };
    reindexRequestPaths.requestsDir = join(dir, 'requests');
    reindexRequestPaths.seenFile = join(dir, 'seen.json');
    mkdirSync(reindexRequestPaths.requestsDir);
    writeFileSync(join(reindexRequestPaths.requestsDir, 'README.md'), 'How.\n');
    writeFileSync(
      join(reindexRequestPaths.requestsDir, 'new-request.md'),
      'Reindex.\n',
    );
    writeFileSync(reindexRequestPaths.seenFile, '[]');
    let compare = sinon
      .stub(boxelUIChecker, 'compareCurrentBoxelUIChecksum')
      .resolves({ previousChecksum: 'same', currentChecksum: 'same' });
    let write = sinon.stub(boxelUIChecker, 'writeCurrentBoxelUIChecksum');
    let published: any[] = [];
    let cleared = 0;
    let reported = 0;
    let host = {
      dbAdapter: db,
      definitionLookup: { clearAllDefinitions: async () => void cleared++ },
      queue: { publish: async (job: unknown) => void published.push(job) },
      reportHostShell: async () => void reported++,
    };
    try {
      assert.deepEqual(await result(runPostDeployment, deploy, {}, { host }), {
        previousChecksum: 'same',
        currentChecksum: 'same',
        newReindexRequests: ['new-request.md'],
      });
      assert.deepEqual(
        published.map((job) => [job.jobType, job.args.realmEvents]),
        [['full-reindex', false]],
      );
      assert.deepEqual(
        JSON.parse(readFileSync(reindexRequestPaths.seenFile, 'utf8')),
        ['new-request.md'],
      );
      assert.true(write.notCalled, 'an unchanged checksum is not rewritten');

      assert.deepEqual(
        (await result(runPostDeployment, deploy, {}, { host }))
          .newReindexRequests,
        [],
      );
      assert.strictEqual(published.length, 1, 'a seen request queues nothing');
      assert.strictEqual(cleared, 2, 'every deploy clears the definitions');
      assert.strictEqual(reported, 2, 'every deploy reports the host shell');
    } finally {
      compare.restore();
      write.restore();
      Object.assign(reindexRequestPaths, originalPaths);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a completed checkout grants the user the credits it bought, and tells them', async function (assert) {
    let matrixUserId = `@buyer-${uuidv4()}:localhost`;
    let user = await insertUser(db, matrixUserId, 'cus_procedure', null);
    let notified = new Deferred<[string, string]>();
    let event = {
      id: `evt_${uuidv4()}`,
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_procedure',
          object: 'checkout.session',
          customer: 'cus_procedure',
          metadata: { user_id: user.id, credit_reload_amount: '500' },
        },
      },
    };
    assert.strictEqual(
      await result(applyStripeEvent, stripe, event, {
        host: {
          dbAdapter: db,
          sendEvent: async (to: string, type: string) =>
            notified.fulfill([to, type]),
        },
      }),
      undefined,
    );
    assert.strictEqual(
      await sumUpCreditsLedger(db, {
        userId: user.id,
        creditType: 'extra_credit',
      }),
      500,
    );
    assert.true((await getStripeEventById(db, event.id))?.is_processed);
    assert.deepEqual(await notified.promise, [
      matrixUserId,
      'billing-notification',
    ]);
  });

  test('a worker’s realm event is broadcast in its realm, and a realm this server doesn’t hold is not found', async function (assert) {
    let broadcast: unknown[] = [];
    let realmURL = `${SERVER}test/`;
    let host = {
      reconciler: {
        lookupOrMount: async (url: string) =>
          url === realmURL
            ? {
                broadcastEvent: async (event: unknown) => broadcast.push(event),
              }
            : undefined,
      },
    };
    let event = { eventName: 'index', indexType: 'incremental' } as any;
    assert.deepEqual(
      await result(
        runWorkerRequest,
        worker,
        { type: 'broadcast-realm-event', event, realm: realmURL },
        { host },
      ),
      { ok: true },
    );
    assert.deepEqual(broadcast, [event]);
    let missing = await run(
      runWorkerRequest,
      worker,
      {
        type: 'broadcast-realm-event',
        event,
        realm: `${SERVER}elsewhere/`,
      },
      { host },
    );
    assert.deepEqual((missing as Refusal).reason, {
      code: 'not-found',
      id: `${SERVER}elsewhere/`,
    });
    assert.deepEqual(broadcast, [event], 'nothing more was broadcast');
  });

  test('the secure origin and the host app’s page are read by anyone', async function (assert) {
    for (let requester of [session(), { kind: 'anonymous' } as Requester]) {
      let noOrigin = await run(
        readSecureOriginInfo,
        requester,
        {},
        { target: { kind: 'caller' }, host: { secureOriginURL: undefined } },
      );
      assert.true(isRefusal(noOrigin), 'no secure origin is refused');
      let { kind, reason, message } = noOrigin as Refusal;
      assert.deepEqual(
        { kind, reason, message },
        {
          kind: 'final',
          reason: { code: 'not-found', id: 'secure-origin' },
          message: 'this realm server has no secure origin',
        },
      );
      let asked: unknown[] = [];
      let url = new URL(`${SERVER}_standby`);
      assert.deepEqual(
        await result(
          readHostAppShell,
          requester,
          { url, onHostURL: true },
          {
            target: { kind: 'caller' },
            host: {
              hostAppShell: async (u: URL, onHostURL: boolean) => {
                asked.push([u.href, onHostURL]);
                return { html: '<html></html>', noSite: false };
              },
            },
          },
        ),
        { html: '<html></html>', noSite: false },
      );
      assert.deepEqual(asked, [[url.href, true]]);
    }
  });

  module('client telemetry', function () {
    function beacon(
      body: string,
      declaredLength?: string,
    ): ClientTelemetryInput {
      return {
        declaredLength: declaredLength ?? String(Buffer.byteLength(body)),
        readBody: async () => body,
        clientAddress: '203.0.113.7',
      };
    }

    function storeAdmitting(admitted: boolean, taken: number[] = []) {
      return {
        take: async (_key: string, _limit: unknown, cost: number) => {
          taken.push(cost);
          return admitted
            ? { admitted: true }
            : { admitted: false, retryAfterSeconds: 7 };
        },
      } as unknown as RateLimitStore;
    }

    async function record(
      requester: Requester,
      input: ClientTelemetryInput,
      store = storeAdmitting(true),
    ) {
      return await result(recordClientTelemetry, requester, input, {
        target: { kind: 'caller' },
        host: { telemetryRateLimitStore: store },
      });
    }

    test('a beacon that declares no length, or too long a one, is refused unread', async function (assert) {
      let read = false;
      let unread = {
        declaredLength: undefined,
        readBody: async () => {
          read = true;
          return '{}';
        },
        clientAddress: '203.0.113.7',
      };
      assert.deepEqual(await record(session(), unread), {
        refused: 'length-required',
      });
      assert.deepEqual(
        await record(session(), { ...unread, declaredLength: '262145' }),
        { refused: 'too-large' },
      );
      assert.false(read, 'the body was never read');
    });

    test('a body that is no batch of events is refused', async function (assert) {
      assert.deepEqual(await record(session(), beacon('nope')), {
        refused: 'invalid',
        message: 'Telemetry payload is not valid JSON',
      });
      assert.deepEqual(await record(session(), beacon('{"events":{}}')), {
        refused: 'invalid',
        message: 'Telemetry payload must include an "events" array',
      });
    });

    test('a user’s events are logged as the user’s and never counted; nobody’s are counted per event, as the secure origin’s', async function (assert) {
      let user = `@telemetry-${uuidv4()}:localhost`;
      let taken: number[] = [];
      let store = storeAdmitting(true, taken);
      let body = JSON.stringify({
        client_app: 'host',
        matrix_user_id: '@spoofed:localhost',
        events: [{ type: 'card-load' }, { type: 'wedge' }],
      });
      let lines = await logLinesDuring(['boxel:client-perf'], async () => {
        assert.deepEqual(await record(session(user), beacon(body), store), {
          accepted: true,
        });
        assert.deepEqual(
          await record({ kind: 'anonymous' }, beacon(body), store),
          { accepted: true },
        );
      });
      let logged = lines.map(({ message }) => JSON.parse(message));
      assert.deepEqual(
        logged.map(({ type, client_app, matrix_user_id }) => [
          type,
          client_app,
          matrix_user_id,
        ]),
        [
          ['card-load', 'host', user],
          ['wedge', 'host', user],
          ['card-load', 'secure-origin', null],
          ['wedge', 'secure-origin', null],
        ],
      );
      assert.deepEqual(taken, [2], 'only nobody’s beacon was counted');
    });

    test('nobody’s beacon over the limit is refused with when to retry, and logs nothing', async function (assert) {
      let body = JSON.stringify({ events: [{ type: 'card-load' }] });
      let lines = await logLinesDuring(['boxel:client-perf'], async () => {
        assert.deepEqual(
          await record(
            { kind: 'anonymous' },
            beacon(body),
            storeAdmitting(false),
          ),
          { refused: 'rate-limited', retryAfterSeconds: 7 },
        );
      });
      assert.deepEqual(lines, []);
    });
  });
});
