import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomBytes } from 'crypto';
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher, QueueRunner } from '@cardstack/runtime-common';
import {
  closeServer,
  insertUser,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_CODE_CHALLENGE,
  OAUTH_TEST_CODE_VERIFIER,
  OAUTH_TEST_SERVER_URL,
  OAUTH_TEST_WEB_REDIRECT_URI,
  ROOMY_TOKEN_LIMIT,
  decideOAuthFlow,
  exchangeOAuthCode,
  finishOAuthFlow,
  startOAuthFlow,
  startOAuthProviderServer,
  tokenRequest,
  type OAuthRequester,
} from './helpers/oauth-provider-flow.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import {
  oauthEvents,
  readableMessage,
} from './helpers/oauth-provider-events.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import type { LoopbackNetworkCheck } from '../lib/oauth-provider/network-binding.ts';
import { FINISH_NETWORK_TTL_SECONDS } from '../lib/oauth-provider/objects.ts';
import { BOXEL_CLI_CLIENT_ID } from '../lib/oauth-provider/pre-registered-clients.ts';
import type { TokenLimit } from '../lib/oauth-provider/token-limit.ts';
import type { RealmHttpServer as Server } from '../server.ts';

const CLI_REDIRECT_URI = 'http://127.0.0.1:51234/callback';

// The sentences captured lines give an operator, an event line's `message`
// among them.
function readableLines(logs: string): string[] {
  return logs.split('\n').map(readableMessage);
}

// Addresses from the documentation ranges (RFC 5737, RFC 3849).
const HOME = '203.0.113.17';
const HOME_OTHER_HOST = '203.0.113.200';
const ELSEWHERE = '198.51.100.9';
const HOME_V6 = '2001:db8:1234:1::17';
const HOME_V6_OTHER_SUBNET = '2001:db8:1234:ff::99';
const ELSEWHERE_V6 = '2001:db8:9999::1';

interface StartArgs {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}

function start(
  args: StartArgs,
  {
    loopbackNetworkCheck,
    tokenLimit,
  }: {
    loopbackNetworkCheck?: LoopbackNetworkCheck;
    tokenLimit?: TokenLimit;
  } = {},
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_oauth_network', {
    trustedProxyHops: 1,
    loopbackNetworkCheck,
    tokenLimit,
  });
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let db: PgAdapter;
  let startArgs: StartArgs;

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => closeServer(built);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      db = dbAdapter;
      startArgs = { dbAdapter, publisher, runner };
      server = await start(startArgs);
    },
    afterEach: async () => {
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  // Replaces the module's server, which runs the default check (`log`), with
  // one that enforces it.
  async function enforcing({
    tokenLimit,
  }: { tokenLimit?: TokenLimit } = {}): Promise<void> {
    await closeServer(server!);
    server = undefined;
    server = await start(startArgs, {
      loopbackNetworkCheck: 'enforce',
      tokenLimit,
    });
  }

  async function grantPseudonyms(): Promise<{ grant: string; user: string }[]> {
    let rows = (await db.execute(
      `SELECT id, user_id FROM oauth_provider_grants`,
    )) as { id: string; user_id: string }[];
    return rows.map(({ id, user_id }) => ({
      grant: pseudonym(id),
      user: pseudonym(user_id),
    }));
  }

  async function grantEnds(): Promise<
    { client_id: string; ended_reason: string | null }[]
  > {
    return (await db.execute(
      `SELECT client_id, ended_reason FROM oauth_provider_grants`,
    )) as { client_id: string; ended_reason: string | null }[];
  }

  // A secure window session's `Authorization` header, for a new user.
  async function session(): Promise<string> {
    let matrixId = `@network-${randomBytes(6).toString('hex')}:localhost`;
    await insertUser(db, matrixId, `cus_${matrixId}`, null);
    return await secureSessionAuth(db, matrixId);
  }

  // A browser at `address`: it keeps the cookies the provider sets.
  function browserAt(address: string): OAuthRequester {
    let agent = supertest.agent(server!);
    return {
      get: (url) => agent.get(url).set('X-Forwarded-For', address),
    };
  }

  // Runs a flow in a browser at `address`, the user allowing it, and
  // answers the code the app is sent.
  async function codeFinishedAt(
    address: string,
    clientId: string,
    {
      redirectUri,
      confirmationCode,
    }: { redirectUri: string; confirmationCode?: string },
  ): Promise<string> {
    let browser = browserAt(address);
    let uid = await startOAuthFlow(browser, clientId, {
      redirectUri,
      codeChallenge: OAUTH_TEST_CODE_CHALLENGE,
      confirmationCode,
    });
    let ticket = await decideOAuthFlow(server!, uid, await session());
    return await finishOAuthFlow(browser, uid, ticket);
  }

  function cliCodeFinishedAt(address: string): Promise<string> {
    return codeFinishedAt(address, BOXEL_CLI_CLIENT_ID, {
      redirectUri: CLI_REDIRECT_URI,
      confirmationCode: 'WDJB-MJHT',
    });
  }

  function cliExchangeFrom(address: string, code: string) {
    return exchangeOAuthCode(server!, BOXEL_CLI_CLIENT_ID, code, {
      redirectUri: CLI_REDIRECT_URI,
    }).set('X-Forwarded-For', address);
  }

  async function finishNetworks(): Promise<
    { payload: Record<string, unknown>; lasts_seconds: number }[]
  > {
    return (await db.execute(
      `SELECT payload,
              extract(epoch FROM expires_at - now())::int AS lasts_seconds
         FROM oauth_provider_objects WHERE kind = 'FinishNetwork'`,
    )) as { payload: Record<string, unknown>; lasts_seconds: number }[];
  }

  // The `token issued` line of a boxel-cli exchange from `exchangedFrom` of a
  // code whose flow finished at `finishedAt`.
  async function issuedLine(
    assert: Assert,
    finishedAt: string,
    exchangedFrom: string,
  ): Promise<string | undefined> {
    let code = await cliCodeFinishedAt(finishedAt);
    let status = 0;
    let telemetry = await telemetryDuring(async () => {
      status = (await cliExchangeFrom(exchangedFrom, code)).status;
    });
    assert.strictEqual(status, 200, 'the exchange succeeds whatever matched');
    return readableLines(telemetry.logs).find((line) =>
      line.startsWith('token issued:'),
    );
  }

  test('the finish of a boxel-cli flow records its network, for two minutes at most', async function (assert) {
    let code = await cliCodeFinishedAt(HOME);
    let [recorded, ...others] = await finishNetworks();
    assert.strictEqual(others.length, 0, 'one record');
    assert.deepEqual(
      recorded.payload,
      { family: 4, network: '203.0.113.0/24' },
      "the browser's network and its family, not its address",
    );
    let keptForAWhile =
      recorded.lasts_seconds > 0 &&
      recorded.lasts_seconds <= FINISH_NETWORK_TTL_SECONDS;
    assert.true(
      keptForAWhile,
      `kept no longer than ${FINISH_NETWORK_TTL_SECONDS}s (${recorded.lasts_seconds}s)`,
    );
    let exchanged = await cliExchangeFrom(HOME, code);
    assert.strictEqual(exchanged.status, 200, exchanged.text);
  });

  test('an exchange from another address in the same IPv4 /24 is logged as the same network', async function (assert) {
    assert.strictEqual(
      await issuedLine(assert, HOME, HOME_OTHER_HOST),
      'token issued: client boxel-cli, network same',
    );
  });

  test('an exchange from another IPv4 network is logged as another network, and still succeeds', async function (assert) {
    assert.strictEqual(
      await issuedLine(assert, HOME, ELSEWHERE),
      'token issued: client boxel-cli, network other',
    );
  });

  test('the token-issued event carries the comparison as networkMatch, its grant and user by pseudonym, and neither network', async function (assert) {
    let code = await cliCodeFinishedAt(HOME);
    let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
      let exchanged = await cliExchangeFrom(ELSEWHERE, code);
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
    let issued = oauthEvents(lines).filter(
      ({ event }) => event === 'token-issued',
    );
    assert.strictEqual(issued.length, 1, 'one token-issued event');
    assert.strictEqual(issued[0].networkMatch, 'other');
    assert.strictEqual(issued[0].client, 'boxel-cli');
    assert.deepEqual(
      [{ grant: issued[0].grant, user: issued[0].user }],
      await grantPseudonyms(),
      'the grant and its user, so an alert can count users',
    );
    assert.false('network' in issued[0], 'no network pseudonym');
  });

  test('IPv6 addresses compare by their /48', async function (assert) {
    assert.strictEqual(
      await issuedLine(assert, HOME_V6, HOME_V6_OTHER_SUBNET),
      'token issued: client boxel-cli, network same',
      'another /64 in the same /48',
    );
    assert.strictEqual(
      await issuedLine(assert, HOME_V6, ELSEWHERE_V6),
      'token issued: client boxel-cli, network other',
      'another /48',
    );
  });

  test('a finish and an exchange of different address families are logged as such', async function (assert) {
    assert.strictEqual(
      await issuedLine(assert, HOME_V6, HOME),
      'token issued: client boxel-cli, network other-family',
    );
  });

  test("an exchange the library refuses doesn't spend the record, so the one that follows still compares", async function (assert) {
    let code = await cliCodeFinishedAt(HOME);
    // With no `redirect_uri`, Boxel's check finds the code's grant, and the
    // library refuses the exchange without spending the code.
    let refused = await tokenRequest(server!, {
      grant_type: 'authorization_code',
      client_id: BOXEL_CLI_CLIENT_ID,
      code,
      code_verifier: OAUTH_TEST_CODE_VERIFIER,
    }).set('X-Forwarded-For', ELSEWHERE);
    assert.strictEqual(refused.status, 400, refused.text);
    assert.strictEqual(
      (await finishNetworks()).length,
      1,
      'the record is still there',
    );
    let telemetry = await telemetryDuring(async () => {
      let exchanged = await cliExchangeFrom(ELSEWHERE, code);
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
    assert.true(
      readableLines(telemetry.logs).includes(
        'token issued: client boxel-cli, network other',
      ),
      telemetry.logs,
    );
  });

  test('an exchange with no recorded network is logged as unknown', async function (assert) {
    let code = await cliCodeFinishedAt(HOME);
    await db.execute(
      `DELETE FROM oauth_provider_objects WHERE kind = 'FinishNetwork'`,
    );
    let telemetry = await telemetryDuring(async () => {
      let exchanged = await cliExchangeFrom(HOME, code);
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
    assert.true(
      readableLines(telemetry.logs).includes(
        'token issued: client boxel-cli, network unknown',
      ),
      telemetry.logs,
    );
  });

  test("a client that isn't a pre-registered app on the user's computer records no network, and its exchange says nothing of one", async function (assert) {
    let registered = await supertest(server!)
      .post('/_oauth-provider/reg')
      .set('Host', OAUTH_TEST_SERVER_URL.host)
      .set('X-Forwarded-For', HOME)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          client_name: 'Test App',
          redirect_uris: [OAUTH_TEST_WEB_REDIRECT_URI],
        }),
      );
    assert.strictEqual(registered.status, 201, registered.text);
    let clientId = registered.body.client_id as string;
    let code = await codeFinishedAt(HOME, clientId, {
      redirectUri: OAUTH_TEST_WEB_REDIRECT_URI,
    });
    assert.deepEqual(await finishNetworks(), [], 'nothing recorded');
    let telemetry = await telemetryDuring(async () => {
      let exchanged = await exchangeOAuthCode(server!, clientId, code).set(
        'X-Forwarded-For',
        ELSEWHERE,
      );
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
    assert.true(
      readableLines(telemetry.logs).includes(
        `token issued: client ${clientId}`,
      ),
      telemetry.logs,
    );
  });

  // `/_oauth-provider/*` keeps only its method and path in Sentry
  // (`lib/request-telemetry.ts`), so neither the network nor the address it is
  // worked out from reaches it, in a request's headers or a span's data.
  test('no network or address is logged or sent to Sentry', async function (assert) {
    let telemetry = await telemetryDuring(async () => {
      let code = await cliCodeFinishedAt(HOME);
      let exchanged = await cliExchangeFrom(ELSEWHERE, code);
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
    assert.true(
      telemetry.logs.includes('network other'),
      'precondition: the comparison was logged',
    );
    let transactionNames = telemetry.transactions.map((t) => t.transaction);
    for (let name of [
      'GET /_oauth-provider/interaction/:uid/finish',
      'POST /_oauth-provider/token',
    ]) {
      assert.true(
        transactionNames.includes(name),
        `precondition: ${name} was recorded as a transaction`,
      );
    }
    assertNoSecrets(assert, telemetry, {
      "browser's network": '203.0.113.0',
      "app's network": '198.51.100.0',
      "browser's address": HOME,
      "app's address": ELSEWHERE,
    });
  });

  module('enforced', function () {
    test('an exchange from another network is refused, its grant ended, and the code is no use afterwards', async function (assert) {
      await enforcing();
      let code = await cliCodeFinishedAt(HOME);
      let refused: supertest.Response | undefined;
      let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
        refused = await cliExchangeFrom(ELSEWHERE, code);
      });
      assert.strictEqual(refused!.status, 400, refused!.text);
      assert.deepEqual(refused!.body, {
        error: 'invalid_grant',
        error_description:
          'the sign-in was allowed from another network than this one',
        boxel_reason: 'network',
      });
      assert.deepEqual(await grantEnds(), [
        { client_id: BOXEL_CLI_CLIENT_ID, ended_reason: 'network' },
      ]);

      let readable = lines.map(({ message }) => readableMessage(message));
      assert.true(
        readable.includes(
          'token refused: invalid_grant, client boxel-cli, network other',
        ),
        readable.join('\n'),
      );
      assert.true(
        readable.includes('grant ended: network, client boxel-cli'),
        readable.join('\n'),
      );
      assert.false(
        readable.some((line) => line.startsWith('token issued:')),
        'no token issued',
      );
      let [event, ...others] = oauthEvents(lines).filter(
        ({ event }) => event === 'token-refused',
      );
      assert.strictEqual(others.length, 0, 'one token-refused event');
      assert.strictEqual(event.error, 'invalid_grant');
      assert.strictEqual(event.client, 'boxel-cli');
      assert.strictEqual(event.networkMatch, 'other');
      assert.deepEqual(
        [{ grant: event.grant, user: event.user }],
        await grantPseudonyms(),
        'the grant it ended, and its user',
      );

      let retried = await cliExchangeFrom(HOME, code);
      assert.strictEqual(
        retried.status,
        400,
        'not even from the network that allowed it',
      );
      assert.strictEqual(retried.body.error, 'invalid_grant');
      assert.false('access_token' in retried.body, 'no token');
    });

    // The library reads an empty `redirect_uri` as missing, and fills in the
    // client's one registered redirect URI: for boxel-cli, the portless
    // `http://127.0.0.1/callback`. Whoever starts the flow picks the redirect
    // URI, so each way of naming it must still be compared.
    test('a code for the registered redirect URI is compared however the exchange names it', async function (assert) {
      await enforcing();
      let registered = 'http://127.0.0.1/callback';
      for (let [how, redirect] of [
        ['exactly', registered],
        ['left out', undefined],
        ['empty', ''],
      ] as const) {
        let code = await codeFinishedAt(HOME, BOXEL_CLI_CLIENT_ID, {
          redirectUri: registered,
          confirmationCode: 'WDJB-MJHT',
        });
        let refused = await tokenRequest(server!, {
          grant_type: 'authorization_code',
          client_id: BOXEL_CLI_CLIENT_ID,
          code,
          code_verifier: OAUTH_TEST_CODE_VERIFIER,
          ...(redirect === undefined ? {} : { redirect_uri: redirect }),
        }).set('X-Forwarded-For', ELSEWHERE);
        assert.strictEqual(refused.status, 400, `${how}: ${refused.text}`);
        assert.strictEqual(refused.body.boxel_reason, 'network', how);
        assert.false('access_token' in refused.body, `${how}: no token`);
      }
    });

    test('a refusal logs no address or network, or sends one to Sentry', async function (assert) {
      await enforcing();
      let telemetry = await telemetryDuring(async () => {
        let code = await cliCodeFinishedAt(HOME);
        let refused = await cliExchangeFrom(ELSEWHERE, code);
        assert.strictEqual(refused.status, 400, refused.text);
      });
      assert.true(
        telemetry.logs.includes('network other'),
        'precondition: the refusal was logged',
      );
      assertNoSecrets(assert, telemetry, {
        "browser's network": '203.0.113.0',
        "app's network": '198.51.100.0',
        "browser's address": HOME,
        "app's address": ELSEWHERE,
      });
    });

    test('an exchange from the same network, the other family, or with nothing recorded still succeeds', async function (assert) {
      await enforcing();
      assert.strictEqual(
        await issuedLine(assert, HOME, HOME_OTHER_HOST),
        'token issued: client boxel-cli, network same',
      );
      assert.strictEqual(
        await issuedLine(assert, HOME_V6, HOME),
        'token issued: client boxel-cli, network other-family',
      );
      let code = await cliCodeFinishedAt(HOME);
      await db.execute(
        `DELETE FROM oauth_provider_objects WHERE kind = 'FinishNetwork'`,
      );
      let exchanged = await cliExchangeFrom(ELSEWHERE, code);
      assert.strictEqual(exchanged.status, 200, 'unknown is not refused');
      assert.deepEqual(
        (await grantEnds()).map(({ ended_reason }) => ended_reason),
        [null, null, null],
        'no grant ended',
      );
    });

    test('a refusal counts against the failure limit of the address that sent it', async function (assert) {
      await enforcing({
        tokenLimit: {
          ...ROOMY_TOKEN_LIMIT,
          failures: {
            ...ROOMY_TOKEN_LIMIT.failures,
            perAddress: { requests: 1, windowSeconds: 600 },
          },
        },
      });
      let code = await cliCodeFinishedAt(HOME);
      let refused = await cliExchangeFrom(ELSEWHERE, code);
      assert.strictEqual(refused.status, 400, refused.text);
      let next = await tokenRequest(server!, {
        grant_type: 'authorization_code',
        client_id: BOXEL_CLI_CLIENT_ID,
        code: 'not-a-code',
        code_verifier: OAUTH_TEST_CODE_VERIFIER,
        redirect_uri: CLI_REDIRECT_URI,
      }).set('X-Forwarded-For', ELSEWHERE);
      assert.strictEqual(
        next.status,
        429,
        'the address has no failures left after the refusal',
      );
    });

    test("a client that isn't a pre-registered app on the user's computer is never refused for its network", async function (assert) {
      await enforcing();
      let registered = await supertest(server!)
        .post('/_oauth-provider/reg')
        .set('Host', OAUTH_TEST_SERVER_URL.host)
        .set('X-Forwarded-For', HOME)
        .set('Content-Type', 'application/json')
        .send(
          JSON.stringify({
            client_name: 'Test App',
            redirect_uris: [OAUTH_TEST_WEB_REDIRECT_URI],
          }),
        );
      assert.strictEqual(registered.status, 201, registered.text);
      let clientId = registered.body.client_id as string;
      let code = await codeFinishedAt(HOME, clientId, {
        redirectUri: OAUTH_TEST_WEB_REDIRECT_URI,
      });
      let exchanged = await exchangeOAuthCode(server!, clientId, code).set(
        'X-Forwarded-For',
        ELSEWHERE,
      );
      assert.strictEqual(exchanged.status, 200, exchanged.text);
    });
  });
});
