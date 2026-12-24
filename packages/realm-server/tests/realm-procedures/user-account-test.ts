import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import sinon from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { getStripe } from '@cardstack/billing/stripe-webhook-handlers/stripe';
import {
  getUserByMatrixUserId,
  sumUpCreditsLedger,
} from '@cardstack/billing/billing-queries';
import type { PgAdapter } from '@cardstack/postgres';
import {
  noLimits,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { execute } from '../../realm-procedures/server.ts';
import type { ServerProcedure } from '../../realm-procedures/procedure.ts';
import type { RealmServerDeps } from '../../realm-procedures/server.ts';
import { editWorkspaces } from '../../realm-procedures/procedures/edit-workspaces.ts';
import { createStripeSession } from '../../realm-procedures/procedures/stripe-session.ts';
import { readUserDisplayName } from '../../realm-procedures/procedures/user-display-name.ts';
import {
  createUser,
  fetchUser,
} from '../../realm-procedures/procedures/user.ts';
import {
  ensureMatrixAdminUser,
  insertUser,
  setupDB,
} from '../helpers/index.ts';
import {
  clearedDepsFor,
  listWorkspacesHost,
  registerListUser,
  setWorkspaceListOf,
  workspaceListOf,
} from '../helpers/workspace-list.ts';

// ============================================================================
// The realm server's user and account routes as procedures (`GET` and
// `POST /_user`, `GET /_user-display-name`, `PATCH /_user-realms`, `POST
// /_stripe-session`): no server is mounted and no request is sent. Each runs
// through `execute`, as the route does, so Clear admits the caller before the
// work runs; the work reads the database and the test homeserver.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;

const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

function sessionOf(userId: string): UserRequester {
  return {
    kind: 'user',
    bearer: userId,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
  };
}

// An OAuth caller whose token reads realms and nothing more.
function readOnlyOAuth(userId: string): UserRequester {
  return {
    kind: 'user',
    bearer: userId,
    via: 'oauth',
    issuedAt: ISSUED_AT,
    oauth: {
      clientId: 'boxel-cli',
      scopes: ['boxel:read'],
      resourceScopes: BOXEL_API.scopes,
    },
    limits: { ceiling: 'read' },
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  // The daily credit a new account starts with, which the deployment
  // configures.
  let lowCreditThreshold: string | undefined;
  hooks.beforeEach(function () {
    lowCreditThreshold = process.env.LOW_CREDIT_THRESHOLD;
    process.env.LOW_CREDIT_THRESHOLD = '2000';
  });
  hooks.afterEach(function () {
    if (lowCreditThreshold === undefined) {
      delete process.env.LOW_CREDIT_THRESHOLD;
    } else {
      process.env.LOW_CREDIT_THRESHOLD = lowCreditThreshold;
    }
  });

  // Through `execute`, as the route runs each: Clear, then the work.
  async function outcomeOf<I, O>(
    procedure: ServerProcedure<I, O, 'user', any>,
    requester: Requester,
    input: I,
  ): Promise<O | Refusal> {
    let host = {
      ...clearedDepsFor(db, SERVER),
      ...listWorkspacesHost(db),
    } as unknown as RealmServerDeps;
    let executed = await execute(
      host,
      procedure,
      {
        requester,
        target: { kind: 'caller' },
        input: async () => input,
        transport: 'http',
      },
      noLimits,
    );
    return isRefusal(executed) ? executed : executed.result;
  }

  function refusalOf(outcome: unknown): Refusal {
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return outcome;
  }

  test('each procedure asks a user about nothing but the caller, at the level its route needs', function (assert) {
    assert.deepEqual(
      [
        fetchUser,
        createUser,
        readUserDisplayName,
        editWorkspaces,
        createStripeSession,
      ].map(({ descriptor: { name, level, target, posture } }) => ({
        name,
        level,
        target,
        posture,
      })),
      [
        ['fetchUser', 'read'],
        ['createUser', 'write'],
        ['readUserDisplayName', 'read'],
        ['editWorkspaces', 'write'],
        ['createStripeSession', 'write'],
      ].map(([name, level]) => ({
        name,
        level,
        target: 'caller',
        posture: { callers: 'user' },
      })),
    );
  });

  test('Clear refuses a call that names nobody, before any work runs', async function (assert) {
    for (let [procedure, input] of [
      [fetchUser, {}],
      [createUser, {}],
      [readUserDisplayName, {}],
      [editWorkspaces, { add: ['http://example.test/x/'], remove: [] }],
      [
        createStripeSession,
        { returnUrl: null, email: null, plan: null, aiTokenAmount: null },
      ],
    ] as const) {
      let refusal = refusalOf(
        await outcomeOf(procedure as any, { kind: 'anonymous' }, input),
      );
      assert.strictEqual(
        refusal.kind,
        'unauthenticated',
        `${procedure.descriptor.name}: unauthenticated`,
      );
      assert.strictEqual(refusal.message, 'a token is required');
    }
  });

  test('fetchUser answers the caller’s own account, and nothing for a caller with none', async function (assert) {
    let userId = `@fetch-${uuidv4()}:localhost`;
    assert.strictEqual(
      await outcomeOf(fetchUser, sessionOf(userId), {}),
      undefined,
      'no account yet',
    );
    let user = await insertUser(db, userId, 'cus_123', 'fetch@example.test');
    let document = await outcomeOf(fetchUser, sessionOf(userId), {});
    if (!document || isRefusal(document)) {
      throw new Error(`expected an account, got ${JSON.stringify(document)}`);
    }
    assert.strictEqual(document.data.id, user.id);
    assert.strictEqual(document.data.attributes.matrixUserId, userId);
    assert.strictEqual(document.data.attributes.stripeCustomerId, 'cus_123');
    assert.strictEqual(document.data.relationships.subscription, null);
    assert.deepEqual(
      document.included?.map(({ type, id }) => `${type}:${id}`),
      ['plan:free'],
      'a caller with no subscription is on the free plan',
    );
  });

  test('createUser makes the caller’s account once, granting the daily credit only when it is new', async function (assert) {
    let userId = `@create-${uuidv4()}:localhost`;
    await outcomeOf(createUser, sessionOf(userId), {
      registrationToken: 'token-1',
    });
    await outcomeOf(createUser, sessionOf(userId), {
      registrationToken: 'token-1',
    });
    let user = await getUserByMatrixUserId(db, userId);
    assert.ok(user, 'the account exists');
    assert.strictEqual(
      await sumUpCreditsLedger(db, {
        creditType: ['daily_credit'],
        userId: user!.id,
      }),
      2000,
      'granted the threshold once',
    );
  });

  test('createUser fails 500 with the configuration’s message when the low-credit threshold is unset, writing nothing', async function (assert) {
    let userId = `@unset-${uuidv4()}:localhost`;
    delete process.env.LOW_CREDIT_THRESHOLD;
    try {
      await outcomeOf(createUser, sessionOf(userId), {});
      assert.ok(false, 'expected the call to fail');
    } catch (e) {
      assert.ok(
        e instanceof ProcedureFailure,
        'a failure worded for the caller',
      );
      assert.strictEqual((e as ProcedureFailure).status, 500);
      assert.strictEqual(
        (e as ProcedureFailure).message,
        'LOW_CREDIT_THRESHOLD must be set to run daily-credit-grant',
      );
    }
    assert.strictEqual(
      await getUserByMatrixUserId(db, userId),
      null,
      'no account was made',
    );
  });

  test('readUserDisplayName answers the caller’s name, and nothing for a user of another homeserver', async function (assert) {
    let user = await registerListUser('proc-name');
    assert.deepEqual(
      await outcomeOf(readUserDisplayName, readOnlyOAuth(user.userId), {}),
      { displayName: user.displayName },
      'an OAuth token that reads is answered as a session is',
    );
    assert.strictEqual(
      await outcomeOf(
        readUserDisplayName,
        sessionOf(`@someone-${uuidv4()}:elsewhere.example`),
        {},
      ),
      undefined,
    );
  });

  test('editWorkspaces edits the caller’s own list and says what changed; Clear refuses a token that only reads', async function (assert) {
    let user = await registerListUser('proc-edit');
    let kept = `${SERVER}${uuidv4()}/kept/`;
    let dropped = `${SERVER}${uuidv4()}/dropped/`;
    let added = `${SERVER}${uuidv4()}/added/`;
    await setWorkspaceListOf(user, [kept, dropped]);

    let refusal = refusalOf(
      await outcomeOf(editWorkspaces, readOnlyOAuth(user.userId), {
        add: [added],
        remove: [],
      }),
    );
    assert.deepEqual(refusal.reason, {
      code: 'ceiling-exceeded',
      scope: ['boxel:read', 'boxel:write'],
    });
    assert.deepEqual(
      await workspaceListOf(user),
      [kept, dropped],
      'the refused edit changed nothing',
    );

    assert.deepEqual(
      await outcomeOf(editWorkspaces, sessionOf(user.userId), {
        add: [added, kept],
        remove: [dropped, `${SERVER}${uuidv4()}/never-listed/`],
      }),
      { added: [added], removed: [dropped] },
    );
    assert.deepEqual(await workspaceListOf(user), [kept, added]);

    assert.strictEqual(
      await outcomeOf(
        editWorkspaces,
        sessionOf(`@someone-${uuidv4()}:elsewhere.example`),
        { add: [added], remove: [] },
      ),
      undefined,
      'no list on this server for a user of another homeserver',
    );
  });

  module('createStripeSession', function (hooks) {
    let stubs: sinon.SinonStub[] = [];
    hooks.afterEach(function () {
      stubs.forEach((stub) => stub.restore());
      stubs = [];
    });

    const params = {
      returnUrl: 'http://example.test/return',
      email: 'buyer@example.test',
      plan: null,
      aiTokenAmount: '2500',
    };

    test('a caller with no account is refused not-found before any parameter is checked', async function (assert) {
      let refusal = refusalOf(
        await outcomeOf(
          createStripeSession,
          sessionOf(`@nobody-${uuidv4()}:localhost`),
          { ...params, returnUrl: null },
        ),
      );
      assert.deepEqual(refusal.reason, { code: 'not-found' });
      assert.strictEqual(refusal.message, 'user is not found');
    });

    test('a missing parameter is refused invalid-input in the route’s words', async function (assert) {
      let userId = `@params-${uuidv4()}:localhost`;
      await insertUser(db, userId, 'cus_params', 'params@example.test');
      let refusal = refusalOf(
        await outcomeOf(createStripeSession, sessionOf(userId), {
          ...params,
          returnUrl: null,
        }),
      );
      assert.deepEqual(refusal.reason, { code: 'invalid-input' });
      assert.strictEqual(refusal.message, 'returnUrl parameter is required');
    });

    test('Stripe failing is refused invalid-input, naming what went wrong', async function (assert) {
      let userId = `@stripe-${uuidv4()}:localhost`;
      await insertUser(db, userId, 'cus_down', 'down@example.test');
      stubs.push(
        sinon
          .stub(getStripe().checkout.sessions, 'create')
          .rejects(new Error('Stripe is down')),
      );
      let refusal = refusalOf(
        await outcomeOf(createStripeSession, sessionOf(userId), params),
      );
      assert.deepEqual(refusal.reason, { code: 'invalid-input' });
      assert.strictEqual(
        refusal.message,
        'Failed to create Stripe session: Stripe is down',
      );
    });

    test('a checkout for AI credits names the caller’s customer and the price', async function (assert) {
      let userId = `@buyer-${uuidv4()}:localhost`;
      let user = await insertUser(
        db,
        userId,
        'cus_buyer',
        'buyer@example.test',
      );
      let create = sinon
        .stub(getStripe().checkout.sessions, 'create')
        .resolves({ id: 'cs_1', url: 'https://stripe.test/cs_1' } as any);
      stubs.push(create);
      assert.deepEqual(
        await outcomeOf(createStripeSession, sessionOf(userId), params),
        {
          url: 'https://stripe.test/cs_1',
          sessionId: 'cs_1',
          type: 'checkout',
        },
      );
      let [request] = create.firstCall.args as any[];
      assert.strictEqual(request.customer, 'cus_buyer');
      assert.strictEqual(request.mode, 'payment');
      assert.deepEqual(request.metadata, {
        credit_reload_amount: '2500',
        user_id: user.id,
      });
    });
  });
});
