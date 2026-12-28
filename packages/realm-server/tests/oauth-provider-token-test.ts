import QUnit from 'qunit';
const { module, test } = QUnit;
import { request as httpRequest } from 'http';
import type { AddressInfo } from 'net';
import { basename } from 'path';
import sinon from 'sinon';
import supertest from 'supertest';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher, QueueRunner } from '@cardstack/runtime-common';
import {
  closeServer,
  ensureMatrixAdminUser,
  insertUser,
  matrixURL,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_CODE_CHALLENGE,
  OAUTH_TEST_CODE_VERIFIER,
  OAUTH_TEST_ISSUER,
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  OAUTH_TEST_WEB_REDIRECT_URI,
  codeForOAuthClient,
  decideOAuthFlow,
  exchangeOAuthCode,
  finishOAuthFlow,
  randomMatrixId,
  refreshOAuthTokens,
  registerOAuthClient,
  startOAuthFlow,
  startOAuthProviderServer,
  tokenRequest,
  type OAuthTestUser,
  type OAuthTokenResponse,
} from './helpers/oauth-provider-flow.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { oauthEvents } from './helpers/oauth-provider-events.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { testOAuthSecureOriginURL } from './helpers/oauth-provider.ts';
import { deleteExpiredOAuthProviderRows } from '../lib/oauth-provider/cleanup.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import {
  endGrant,
  revokeUserOAuthGrants,
  revokeUserSessionsAndOAuthGrants,
} from '../lib/oauth-provider/grants.ts';
import {
  AuthorizationCodeAdapter,
  sha256Hex,
} from '../lib/oauth-provider/objects.ts';
import type { OAuthResourceDefinition } from '../lib/oauth-provider/registry.ts';
import {
  DEFAULT_TOKEN_LIMIT,
  type TokenLimit,
} from '../lib/oauth-provider/token-limit.ts';
import { TokenAdapter } from '../lib/oauth-provider/tokens.ts';
import {
  DEVICE_SWEEP_DELAY_MS,
  runDueDeviceSweeps,
} from '../lib/secure-session.ts';
import { BOXEL_CLI_CLIENT_ID } from '../lib/oauth-provider/pre-registered-clients.ts';
import type { RealmHttpServer as Server } from '../server.ts';

const serverURL = OAUTH_TEST_SERVER_URL;
const SECOND_RESOURCE = `${OAUTH_TEST_ISSUER}/test-second`;
const TEST_RESOURCES: OAuthResourceDefinition[] = [
  {
    path: '/test-second',
    name: 'Test second resource',
    description: 'A test resource.',
    coverage: 'Test only.',
    scopes: [
      {
        name: 'boxel:read',
        description: 'Read.',
        label: 'Read',
        caution: false,
        routes: [],
      },
    ],
    clients: 'open',
  },
];

interface StartOptions {
  tokenLimit?: TokenLimit;
}

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  { tokenLimit }: StartOptions = {},
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_oauth_token', {
    testResources: TEST_RESOURCES,
    ...(tokenLimit ? { tokenLimit } : {}),
  });
}

interface GrantRow {
  id: string;
  ended_reason: string | null;
  ended: boolean;
}

function setupProvider(hooks: NestedHooks, options: StartOptions = {}) {
  let state: { server?: Server; db?: PgAdapter } = {};
  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: `${import.meta.filename}:${JSON.stringify(options)}`,
    build: async (args) => {
      let built = await start(args, options);
      return () => closeServer(built);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      state.db = dbAdapter;
      state.server = await start({ dbAdapter, publisher, runner }, options);
    },
    afterEach: async () => {
      if (state.server) {
        await closeServer(state.server);
        state.server = undefined;
      }
    },
  });
  return state;
}

module(basename(import.meta.filename), function () {
  module('with roomy limits', function (hooks) {
    let state = setupProvider(hooks);
    let server = () => state.server!;
    let db = () => state.db!;

    async function user(): Promise<OAuthTestUser> {
      let matrixId = randomMatrixId('token');
      let { id } = await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      return {
        matrixId,
        id,
        session: await secureSessionAuth(db(), matrixId),
      };
    }

    // A registered client, a user, and the code a whole flow sends the app.
    async function codeFor(
      options: Parameters<typeof codeForOAuthClient>[3] = {},
    ) {
      let clientId = await registerOAuthClient(server());
      let who = await user();
      let code = await codeForOAuthClient(
        server(),
        clientId,
        who.session,
        options,
      );
      return { clientId, user: who, code };
    }

    async function tokensFor(
      options: Parameters<typeof codeForOAuthClient>[3] = {},
    ) {
      let { clientId, user: who, code } = await codeFor(options);
      let response = await exchangeOAuthCode(server(), clientId, code);
      if (response.status !== 200) {
        throw new Error(`the code exchange failed: ${response.text}`);
      }
      return {
        clientId,
        user: who,
        code,
        tokens: response.body as OAuthTokenResponse,
      };
    }

    async function grants(): Promise<GrantRow[]> {
      return (await db().execute(
        `SELECT id, ended_reason, ended_at IS NOT NULL AS ended
           FROM oauth_provider_grants ORDER BY created_at`,
      )) as unknown as GrantRow[];
    }

    async function tokenRows() {
      return (await db().execute(
        `SELECT kind, resource, scope, rotation,
                consumed_at IS NOT NULL AS consumed,
                revoked_at IS NOT NULL AS revoked
           FROM oauth_provider_tokens ORDER BY kind, rotation`,
      )) as {
        kind: string;
        resource: string | null;
        scope: string;
        rotation: number | null;
        consumed: boolean;
        revoked: boolean;
      }[];
    }

    // Moves a refresh token's first use back, as though it were `seconds`
    // ago.
    async function usedSecondsAgo(refreshToken: string, seconds: number) {
      await db().execute(
        `UPDATE oauth_provider_tokens
            SET consumed_at = now() - make_interval(secs => $2)
          WHERE id_hash = decode($1, 'hex')`,
        { bind: [sha256Hex(refreshToken), seconds] },
      );
    }

    module('code exchange', function () {
      test('a code and its verifier get an access token bound to the resource, and a refresh token on a grant that renews', async function (assert) {
        let { tokens } = await tokensFor();
        assert.strictEqual(tokens.token_type, 'Bearer');
        assert.ok(tokens.access_token, 'an access token');
        assert.ok(
          tokens.refresh_token,
          'a refresh token, with no offline_access asked for',
        );
        assert.strictEqual(tokens.expires_in, 600, 'lasting 10 minutes');
        assert.strictEqual(tokens.scope, 'boxel:read');
        let rows = await tokenRows();
        assert.deepEqual(
          rows.map(({ kind, resource, scope }) => ({ kind, resource, scope })),
          [
            {
              kind: 'AccessToken',
              resource: OAUTH_TEST_MCP,
              scope: 'boxel:read',
            },
            {
              kind: 'RefreshToken',
              resource: OAUTH_TEST_MCP,
              scope: 'boxel:read',
            },
          ],
          'both stored, the access token bound to the one resource',
        );
      });

      test('boxel-cli exchanges its code from a loopback port and refreshes, as Boxel registered it', async function (assert) {
        let who = await user();
        let redirectUri = 'http://127.0.0.1:51234/callback';
        let code = await codeForOAuthClient(
          server(),
          BOXEL_CLI_CLIENT_ID,
          who.session,
          { redirectUri, confirmationCode: 'WDJB-MJHT' },
        );
        let exchanged = await exchangeOAuthCode(
          server(),
          BOXEL_CLI_CLIENT_ID,
          code,
          { redirectUri },
        );
        assert.strictEqual(exchanged.status, 200, exchanged.text);
        let tokens = exchanged.body as OAuthTokenResponse;
        assert.ok(tokens.refresh_token, 'a refresh token on a renewing grant');
        let refreshed = await refreshOAuthTokens(
          server(),
          BOXEL_CLI_CLIENT_ID,
          tokens.refresh_token!,
        );
        assert.strictEqual(refreshed.status, 200, refreshed.text);
        let [grant] = (await db().execute(
          `SELECT client_id, exchanged_at IS NOT NULL AS exchanged
             FROM oauth_provider_grants`,
        )) as { client_id: string; exchanged: boolean }[];
        assert.deepEqual(grant, {
          client_id: BOXEL_CLI_CLIENT_ID,
          exchanged: true,
        });
      });

      test('a grant that does not renew gets no refresh token, and an access token lasting up to an hour', async function (assert) {
        let { tokens } = await tokensFor({ renew: false });
        assert.ok(tokens.access_token);
        assert.strictEqual(tokens.refresh_token, undefined, 'no refresh token');
        let aboutAnHour = tokens.expires_in > 3500 && tokens.expires_in <= 3600;
        assert.true(
          aboutAnHour,
          `lasting about an hour, never past the grant (${tokens.expires_in})`,
        );
      });

      test('a client that may not use the refresh grant gets no refresh token', async function (assert) {
        let clientId = await registerOAuthClient(server(), {
          grantTypes: ['authorization_code'],
        });
        let who = await user();
        let code = await codeForOAuthClient(server(), clientId, who.session);
        let response = await exchangeOAuthCode(server(), clientId, code);
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(response.body.refresh_token, undefined);
      });

      test('a wrong verifier is refused', async function (assert) {
        let { clientId, code } = await codeFor();
        let response = await exchangeOAuthCode(server(), clientId, code, {
          verifier: 'another-verifier-'.padEnd(64, 'x'),
        });
        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.body.error, 'invalid_grant');
      });

      test('a code used twice ends its grant and the tokens it issued', async function (assert) {
        let { clientId, code, tokens } = await tokensFor();
        let again = await exchangeOAuthCode(server(), clientId, code);
        assert.strictEqual(again.status, 400);
        assert.strictEqual(again.body.error, 'invalid_grant');
        let [grant] = await grants();
        assert.deepEqual(
          { ended: grant.ended, reason: grant.ended_reason },
          { ended: true, reason: 'reuse' },
          'the grant ended as reuse',
        );
        assert.deepEqual(await tokenRows(), [], 'its tokens are gone');
        let refresh = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(refresh.status, 400, 'its refresh token is refused');
      });

      test('two exchanges of one code at once give tokens at most once, and end the grant', async function (assert) {
        let { clientId, code } = await codeFor();
        let responses = await Promise.all([
          exchangeOAuthCode(server(), clientId, code),
          exchangeOAuthCode(server(), clientId, code),
        ]);
        let statuses = responses.map(({ status }) => status).sort();
        // The second ends the grant, and the first's tokens are refused if
        // it ends before they are stored.
        assert.true(
          [JSON.stringify([200, 400]), JSON.stringify([400, 400])].includes(
            JSON.stringify(statuses),
          ),
          `at most one exchange gets tokens (${statuses})`,
        );
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse', 'the grant ended');
        assert.deepEqual(
          await tokenRows(),
          [],
          'and none of its tokens is left',
        );
      });

      test('a code that expires before it is marked used is refused without ending its grant', async function (assert) {
        let { code } = await codeFor();
        // As though the code expired between the library finding it and
        // marking it used.
        await db().execute(
          `UPDATE oauth_provider_objects SET expires_at = now() - interval '1 second'
            WHERE kind = 'AuthorizationCode' AND id_hash = decode($1, 'hex')`,
          { bind: [sha256Hex(code)] },
        );
        await assert.rejects(
          new AuthorizationCodeAdapter(db()).consume(code),
          (error: { error?: string; error_detail?: string }) =>
            error.error === 'invalid_grant' &&
            /expired/.test(error.error_detail ?? ''),
          'it is refused as expired',
        );
        let [grant] = await grants();
        assert.false(grant.ended, 'and its grant is not ended as reuse');
      });

      test('a request for two resources at once is refused', async function (assert) {
        let twoResources = { resources: [OAUTH_TEST_MCP, SECOND_RESOURCE] };
        let first = await codeFor(twoResources);
        let both = await exchangeOAuthCode(
          server(),
          first.clientId,
          first.code,
        );
        assert.strictEqual(both.status, 400, 'naming none, with two granted');
        assert.strictEqual(both.body.error, 'invalid_target');
        // A code is spent by an exchange that fails, so each request below
        // is a new flow's.
        let named = await codeFor(twoResources);
        let namingBoth = await supertest(server())
          .post('/_oauth-provider/token')
          .set('Host', serverURL.host)
          .set('Content-Type', 'application/x-www-form-urlencoded')
          .send(
            new URLSearchParams([
              ['grant_type', 'authorization_code'],
              ['client_id', named.clientId],
              ['code', named.code],
              ['code_verifier', OAUTH_TEST_CODE_VERIFIER],
              ['redirect_uri', OAUTH_TEST_WEB_REDIRECT_URI],
              ['resource', OAUTH_TEST_MCP],
              ['resource', SECOND_RESOURCE],
            ]).toString(),
          );
        assert.strictEqual(namingBoth.status, 400, 'naming both');
        assert.strictEqual(namingBoth.body.error, 'invalid_target');
        let second = await codeFor(twoResources);
        let one = await exchangeOAuthCode(
          server(),
          second.clientId,
          second.code,
          {
            resource: SECOND_RESOURCE,
          },
        );
        assert.strictEqual(one.status, 200, 'naming one of them');
        let [row] = (await db().execute(
          `SELECT resource FROM oauth_provider_tokens WHERE kind = 'AccessToken'`,
        )) as { resource: string }[];
        assert.strictEqual(row.resource, SECOND_RESOURCE, 'bound to that one');
      });
    });

    module('refresh', function () {
      test('every refresh rotates the refresh token', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(first.status, 200, first.text);
        assert.notStrictEqual(
          first.body.refresh_token,
          tokens.refresh_token,
          'a new refresh token',
        );
        assert.ok(first.body.access_token, 'and a new access token');
        let second = await refreshOAuthTokens(
          server(),
          clientId,
          first.body.refresh_token,
        );
        assert.strictEqual(second.status, 200, second.text);
        assert.deepEqual(
          (await tokenRows())
            .filter(({ kind }) => kind === 'RefreshToken')
            .map(({ rotation, consumed }) => ({ rotation, consumed })),
          [
            { rotation: 0, consumed: true },
            { rotation: 1, consumed: true },
            { rotation: 2, consumed: false },
          ],
          'one chain, each token used once',
        );
      });

      test('a refresh token presented again within 30 seconds rotates again', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(first.status, 200);
        let retry = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(retry.status, 200, retry.text);
        assert.ok(retry.body.refresh_token, 'a refresh token again');
        let [grant] = await grants();
        assert.false(grant.ended, 'the grant goes on');
        let next = await refreshOAuthTokens(
          server(),
          clientId,
          retry.body.refresh_token,
        );
        assert.strictEqual(next.status, 200, 'and the retry’s token works');
      });

      test('a refresh token presented again after 30 seconds ends its grant', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(first.status, 200);
        await usedSecondsAgo(tokens.refresh_token!, 31);
        let reuse = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(reuse.status, 400);
        assert.strictEqual(reuse.body.error, 'invalid_grant');
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse', 'the grant ended');
        let child = await refreshOAuthTokens(
          server(),
          clientId,
          first.body.refresh_token,
        );
        assert.strictEqual(
          child.status,
          400,
          'its newest token is refused too',
        );
      });

      test('two refreshes of one token at once both succeed', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let responses = await Promise.all([
          refreshOAuthTokens(server(), clientId, tokens.refresh_token!),
          refreshOAuthTokens(server(), clientId, tokens.refresh_token!),
        ]);
        assert.deepEqual(
          responses.map(({ status }) => status),
          [200, 200],
        );
        let [grant] = await grants();
        assert.false(grant.ended, 'the grant goes on');
      });

      test('a token presented again after one it issued was used ends its grant, even within 30 seconds', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        let second = await refreshOAuthTokens(
          server(),
          clientId,
          first.body.refresh_token,
        );
        assert.strictEqual(second.status, 200);
        let replay = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(replay.status, 400);
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse');
      });

      test('once one of two sibling tokens is used, presenting the other ends the grant', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let [a, b] = [
          await refreshOAuthTokens(server(), clientId, tokens.refresh_token!),
          await refreshOAuthTokens(server(), clientId, tokens.refresh_token!),
        ];
        assert.strictEqual(a.status, 200);
        assert.strictEqual(b.status, 200, 'the retry gets a sibling');
        let used = await refreshOAuthTokens(
          server(),
          clientId,
          a.body.refresh_token,
        );
        assert.strictEqual(used.status, 200, 'one sibling is used');
        let sibling = await refreshOAuthTokens(
          server(),
          clientId,
          b.body.refresh_token,
        );
        assert.strictEqual(sibling.status, 400, 'the other is refused');
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse', 'and the grant ended');
      });

      test('of two sibling tokens presented at once, one is used and the grant ends', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let a = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        let b = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(b.status, 200, 'the retry gets a sibling');
        let responses = await Promise.all([
          refreshOAuthTokens(server(), clientId, a.body.refresh_token),
          refreshOAuthTokens(server(), clientId, b.body.refresh_token),
        ]);
        let statuses = responses.map(({ status }) => status).sort();
        // The one refused ends the grant, and the other's tokens are refused
        // too if it ends before they are stored.
        assert.true(
          [JSON.stringify([200, 400]), JSON.stringify([400, 400])].includes(
            JSON.stringify(statuses),
          ),
          `at most one sibling gets tokens (${statuses})`,
        );
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse', 'and the grant ended');
        assert.deepEqual(
          await tokenRows(),
          [],
          'and none of its tokens is left',
        );
      });

      test('a sibling stored after another was used is refused, and ends the grant', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let a = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        let b = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(b.status, 200, 'the retry gets a sibling');
        let used = await refreshOAuthTokens(
          server(),
          clientId,
          a.body.refresh_token,
        );
        assert.strictEqual(used.status, 200, 'one sibling is used');
        // As though the other were stored only after its sibling's use
        // revoked the rest: neither used nor revoked.
        await db().execute(
          `UPDATE oauth_provider_tokens SET revoked_at = NULL
            WHERE id_hash = decode($1, 'hex')`,
          { bind: [sha256Hex(b.body.refresh_token)] },
        );
        let sibling = await refreshOAuthTokens(
          server(),
          clientId,
          b.body.refresh_token,
        );
        assert.strictEqual(sibling.status, 400, 'the other is refused');
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'reuse', 'and the grant ended');
      });

      test('the grace window runs from first use, which a retry within it does not move', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(first.status, 200);
        await usedSecondsAgo(tokens.refresh_token!, 20);
        let retry = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(retry.status, 200, 'a retry 20 seconds on works');
        let [{ still }] = (await db().execute(
          `SELECT consumed_at <= now() - interval '19 seconds' AS still
             FROM oauth_provider_tokens WHERE id_hash = decode($1, 'hex')`,
          { bind: [sha256Hex(tokens.refresh_token!)] },
        )) as { still: boolean }[];
        assert.true(still, 'and leaves when the token was first used');
      });

      test('a refresh fails once the grant has expired', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        await db().execute(
          `UPDATE oauth_provider_grants
              SET created_at = now() - interval '31 days',
                  expires_at = now() - interval '1 day'`,
        );
        let response = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.body.error, 'invalid_grant');
      });

      test('a refresh fails once the grant has ended', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        let [grant] = await grants();
        await db().execute(
          `UPDATE oauth_provider_grants
              SET ended_at = now(), ended_reason = 'user' WHERE id = $1`,
          { bind: [grant.id] },
        );
        let response = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(response.status, 400);
      });
    });

    module('storing tokens', function () {
      test('no token is stored for a grant that has ended', async function (assert) {
        await tokensFor();
        let [grant] = await grants();
        await endGrant(db(), grant.id, 'user');
        let adapter = new TokenAdapter(db(), 'RefreshToken');
        await assert.rejects(
          adapter.upsert(
            'a-token-issued-as-its-grant-ended',
            { grantId: grant.id, scope: 'boxel:read', rotations: 1 },
            60,
          ),
          (e: any) => e?.error === 'invalid_grant',
          'the token is refused',
        );
        assert.deepEqual(await tokenRows(), [], 'and nothing is stored');
      });

      test('an access token is stored only with one resource', async function (assert) {
        await tokensFor();
        let [grant] = await grants();
        let adapter = new TokenAdapter(db(), 'AccessToken');
        await assert.rejects(
          adapter.upsert(
            'an-access-token-with-no-resource',
            { grantId: grant.id, scope: 'boxel:read' },
            60,
          ),
          /names no single resource/,
          'one with no resource is refused',
        );
        await assert.rejects(
          adapter.upsert(
            'an-access-token-with-two-resources',
            {
              grantId: grant.id,
              scope: 'boxel:read',
              aud: [OAUTH_TEST_MCP, `${OAUTH_TEST_MCP}/other`] as any,
            },
            60,
          ),
          /names no single resource/,
          'and so is one with two',
        );
      });

      test('a store that runs the sweep deletes expired tokens, and a refused one runs none', async function (assert) {
        await tokensFor();
        let [grant] = await grants();
        await endGrant(db(), grant.id, 'user');
        let adapter = new TokenAdapter(db(), 'RefreshToken');
        let random = Math.random;
        // Every store runs the sweep.
        Math.random = () => 0;
        try {
          await db().execute(
            `INSERT INTO oauth_provider_tokens
               (id_hash, kind, grant_id, scope, payload, expires_at, rotation)
               VALUES (decode(md5('an-expired-token'), 'hex'), 'RefreshToken',
                       $1, '', '{}'::jsonb, now() - interval '1 second', 0)`,
            { bind: [grant.id] },
          );
          await assert.rejects(
            adapter.upsert(
              'a-token-for-an-ended-grant',
              { grantId: grant.id, scope: 'boxel:read', rotations: 1 },
              60,
            ),
            (e: any) => e?.error === 'invalid_grant',
          );
          assert.strictEqual(
            (await tokenRows()).length,
            1,
            'a refused store deletes nothing',
          );
          let current = await tokensFor();
          assert.ok(current.tokens.refresh_token, 'a store that succeeds');
          let rows = (await db().execute(
            `SELECT count(*)::int AS n FROM oauth_provider_tokens
              WHERE expires_at <= now()`,
          )) as { n: number }[];
          assert.strictEqual(rows[0].n, 0, 'deletes the expired tokens');
        } finally {
          Math.random = random;
        }
      });
    });

    module('revocation', function (hooks) {
      // A password change's sweep signs devices out as the Matrix server's
      // admin, whom CI's Matrix server doesn't have until it is registered.
      hooks.before(async function () {
        await ensureMatrixAdminUser();
      });

      test("revoking a user's OAuth grants ends them, and their refresh fails", async function (assert) {
        let { clientId, user: who, tokens } = await tokensFor();
        await revokeUserOAuthGrants(db(), who.matrixId);
        let [grant] = await grants();
        assert.strictEqual(grant.ended_reason, 'sessions-revoked');
        assert.deepEqual(await tokenRows(), [], 'its tokens are gone');
        let response = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(response.status, 400);
      });

      test('a flow decided before a revocation and finished after it sends the app no code', async function (assert) {
        let clientId = await registerOAuthClient(server());
        let who = await user();
        let browser = supertest.agent(server());
        let uid = await startOAuthFlow(browser, clientId, {
          codeChallenge: OAUTH_TEST_CODE_CHALLENGE,
        });
        let ticket = await decideOAuthFlow(server(), uid, who.session);
        // The revocation's cutoff is after the decision, by at least a
        // moment.
        await new Promise((resolve) => setTimeout(resolve, 20));
        await revokeUserOAuthGrants(db(), who.matrixId);
        let code: string | undefined;
        try {
          code = await finishOAuthFlow(browser, uid, ticket);
        } catch {
          code = undefined;
        }
        assert.strictEqual(code, undefined, 'the app gets no code');
        let [grant] = await grants();
        assert.strictEqual(
          grant.ended_reason,
          'sessions-revoked',
          'and the grant the flow created has ended',
        );
      });

      test("a password change's first revocation ends the grants made before the change, and leaves those made since, as does its later one", async function (assert) {
        // A grant decided before the password changed.
        let earlier = await tokensFor();
        let who = earlier.user;
        await new Promise((resolve) => setTimeout(resolve, 20));
        // The password changes now, so its sweep is due a delay from now.
        await db().execute(
          `INSERT INTO password_change_device_sweeps (user_id, sweep_at)
             VALUES ($1, NOW() + $2::integer * interval '1 millisecond')`,
          { bind: [who.matrixId, DEVICE_SWEEP_DELAY_MS] },
        );
        // A grant the same user decided with the new password, before the
        // sweep falls due.
        await new Promise((resolve) => setTimeout(resolve, 20));
        let betweenClient = await registerOAuthClient(server());
        let betweenCode = await codeForOAuthClient(
          server(),
          betweenClient,
          who.session,
        );
        let betweenExchange = await exchangeOAuthCode(
          server(),
          betweenClient,
          betweenCode,
        );
        assert.strictEqual(betweenExchange.status, 200, betweenExchange.text);
        // The delay passes: everything recorded moves back by it, so the
        // sweep is due and the order of the change and the grants holds.
        await db().execute(
          `UPDATE password_change_device_sweeps
              SET sweep_at = sweep_at - $1::integer * interval '1 millisecond'`,
          { bind: [DEVICE_SWEEP_DELAY_MS] },
        );
        await db().execute(
          `UPDATE oauth_provider_grants
              SET created_at = created_at - $1::integer * interval '1 millisecond'`,
          { bind: [DEVICE_SWEEP_DELAY_MS] },
        );

        await runDueDeviceSweeps({
          dbAdapter: db(),
          matrixClient: { matrixURL },
        } as any);
        let [sweep] = (await db().execute(
          `SELECT sweep_at IS NULL AS swept, revoke_at IS NOT NULL AS later_due
             FROM password_change_device_sweeps WHERE user_id = $1`,
          { bind: [who.matrixId] },
        )) as { swept: boolean; later_due: boolean }[];
        assert.deepEqual(
          sweep,
          { swept: true, later_due: true },
          'the first pass ran, and the later revocation is still to come',
        );
        let [before, made] = await grants();
        assert.strictEqual(
          before.ended_reason,
          'sessions-revoked',
          'the first revocation ends the grant decided before the change',
        );
        assert.false(
          made.ended,
          'and leaves the one decided after the change, though before the sweep',
        );

        await db().execute(
          `UPDATE password_change_device_sweeps SET revoke_at = NOW()
            WHERE user_id = $1`,
          { bind: [who.matrixId] },
        );
        await runDueDeviceSweeps({
          dbAdapter: db(),
          matrixClient: { matrixURL },
        } as any);
        let refresh = await refreshOAuthTokens(
          server(),
          betweenClient,
          betweenExchange.body.refresh_token,
        );
        assert.strictEqual(
          refresh.status,
          200,
          'the later revocation, for OpenID tokens, leaves that grant',
        );
        let rows = await grants();
        assert.false(rows[1].ended, 'which is still current');
      });
    });

    module('storage and telemetry', function () {
      test('an exchange and a reused code are events naming the grant and its user by pseudonym', async function (assert) {
        let { clientId, user: who, code } = await codeFor();
        let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
          let first = await exchangeOAuthCode(server(), clientId, code);
          assert.strictEqual(first.status, 200, first.text);
          let again = await exchangeOAuthCode(server(), clientId, code);
          assert.strictEqual(again.status, 400, again.text);
        });
        let [grant] = await grants();
        // A network is compared apart: the test's caller address decides it.
        let events = oauthEvents(lines).map(
          ({ message: _, network: __, ...event }) => event,
        );
        for (let { network } of oauthEvents(lines)) {
          assert.true(
            /^[0-9a-f]{16}$/.test(String(network ?? '0'.repeat(16))),
            `a network is only ever a pseudonym: ${network}`,
          );
        }
        // By event name: whichever check catches the reuse, the library's
        // or Boxel's, decides whether it is logged before the grant ends.
        assert.deepEqual(
          events
            .filter(({ event }) =>
              ['token-issued', 'reuse', 'grant-ended'].includes(String(event)),
            )
            .sort((a, b) => String(a.event).localeCompare(String(b.event))),
          [
            {
              channel: 'boxel:oauth-provider',
              event: 'grant-ended',
              reason: 'reuse',
              client: clientId,
              grant: pseudonym(grant.id),
              user: pseudonym(who.id),
            },
            {
              channel: 'boxel:oauth-provider',
              event: 'reuse',
              what: 'authorization code',
              grant: pseudonym(grant.id),
              client: clientId,
              user: pseudonym(who.id),
            },
            {
              channel: 'boxel:oauth-provider',
              event: 'token-issued',
              client: clientId,
              grant: pseudonym(grant.id),
              user: pseudonym(who.id),
            },
          ],
        );
        let logged = lines.map(({ message }) => message).join('\n');
        assert.false(logged.includes(grant.id), 'no grant ID is logged');
        assert.false(logged.includes(who.id), 'no user ID is logged');
        assert.false(logged.includes(who.matrixId), 'no Matrix ID is logged');
      });

      test('a reused refresh token is an event naming its grant, its client and its user', async function (assert) {
        let { clientId, user: who, tokens } = await tokensFor();
        let first = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(first.status, 200, first.text);
        await usedSecondsAgo(tokens.refresh_token!, 31);
        let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
          let reuse = await refreshOAuthTokens(
            server(),
            clientId,
            tokens.refresh_token!,
          );
          assert.strictEqual(reuse.status, 400, reuse.text);
        });
        let [grant] = await grants();
        assert.deepEqual(
          oauthEvents(lines)
            .filter(({ event }) => event === 'reuse')
            .map(({ message: _, network: __, ...event }) => event),
          [
            {
              channel: 'boxel:oauth-provider',
              event: 'reuse',
              what: 'refresh token',
              grant: pseudonym(grant.id),
              client: clientId,
              user: pseudonym(who.id),
            },
          ],
        );
      });

      test("a revocation of a user's grants is one event naming the user and the count", async function (assert) {
        let { user: who } = await tokensFor();
        let second = await registerOAuthClient(server());
        let code = await codeForOAuthClient(server(), second, who.session);
        assert.strictEqual(
          (await exchangeOAuthCode(server(), second, code)).status,
          200,
        );
        let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
          await revokeUserOAuthGrants(db(), who.matrixId);
          // A second revocation ends nothing, and logs nothing.
          await revokeUserSessionsAndOAuthGrants(db(), who.matrixId);
        });
        assert.deepEqual(
          oauthEvents(lines)
            .filter(({ event }) => event === 'grants-ended')
            .map(({ message: _, ...event }) => event),
          [
            {
              channel: 'boxel:oauth-provider',
              event: 'grants-ended',
              reason: 'sessions-revoked',
              count: 2,
              user: pseudonym(who.id),
            },
          ],
        );
        let logged = lines.map(({ message }) => message).join('\n');
        assert.false(logged.includes(who.id), 'no user ID is logged');
        assert.false(logged.includes(who.matrixId), 'no Matrix ID is logged');
      });

      test('an operator revoking sessions logs the grants it ended, by user pseudonym', async function (assert) {
        let { user: who } = await tokensFor();
        let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
          await revokeUserSessionsAndOAuthGrants(db(), who.matrixId);
        });
        assert.deepEqual(
          oauthEvents(lines)
            .filter(({ event }) => event === 'grants-ended')
            .map(({ message: _, ...event }) => event),
          [
            {
              channel: 'boxel:oauth-provider',
              event: 'grants-ended',
              reason: 'sessions-revoked',
              count: 1,
              user: pseudonym(who.id),
            },
          ],
        );
      });

      test('no token, code or verifier is stored readable, logged or sent to Sentry', async function (assert) {
        let { clientId, code } = await codeFor();
        let exchanged: OAuthTokenResponse | undefined;
        let refreshed: OAuthTokenResponse | undefined;
        let telemetry = await telemetryDuring(async () => {
          exchanged = (await exchangeOAuthCode(server(), clientId, code))
            .body as OAuthTokenResponse;
          refreshed = (
            await refreshOAuthTokens(
              server(),
              clientId,
              exchanged.refresh_token!,
            )
          ).body as OAuthTokenResponse;
        });
        let secrets = {
          code,
          verifier: OAUTH_TEST_CODE_VERIFIER,
          'access token': exchanged!.access_token,
          'refresh token': exchanged!.refresh_token!,
          'refreshed access token': refreshed!.access_token,
          'refreshed refresh token': refreshed!.refresh_token!,
        };
        assertNoSecrets(assert, telemetry, secrets);
        let stored = JSON.stringify(
          await db().execute(
            `SELECT encode(id_hash, 'hex') AS id_hash, payload::text AS payload
               FROM oauth_provider_tokens
             UNION ALL
             SELECT encode(id_hash, 'hex'), payload::text
               FROM oauth_provider_objects`,
          ),
        );
        for (let [name, value] of Object.entries(secrets)) {
          assert.false(stored.includes(value), `no row holds the ${name}`);
        }
      });
    });

    module('CORS', function () {
      test('a page on another origin cannot call the token endpoint', async function (assert) {
        let { clientId, code } = await codeFor();
        let response = await tokenRequest(
          server(),
          {
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: OAUTH_TEST_CODE_VERIFIER,
            redirect_uri: OAUTH_TEST_WEB_REDIRECT_URI,
          },
          { origin: 'https://elsewhere.example.test' },
        );
        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.body.error, 'invalid_request');
        assert.strictEqual(
          response.headers['access-control-allow-origin'],
          undefined,
          'and its page may not read the answer',
        );
      });

      test('nor through another spelling of the path', async function (assert) {
        let clientId = await registerOAuthClient(server());
        for (let path of [
          '/_oauth-provider/token/',
          '/_oauth-provider/TOKEN',
        ]) {
          let response = await supertest(server())
            .post(path)
            .set('Host', serverURL.host)
            .set('Origin', 'https://elsewhere.example.test')
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send(
              new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: clientId,
                refresh_token: 'not-a-token',
              }).toString(),
            );
          assert.strictEqual(
            response.headers['access-control-allow-origin'],
            undefined,
            `${path} gives the page nothing to read`,
          );
        }
      });

      test("a page on the origin of the client's redirect URI can, as a browser-based client does", async function (assert) {
        let redirectUri = 'http://localhost:6274/oauth/callback';
        let clientId = await registerOAuthClient(server(), { redirectUri });
        let who = await user();
        let code = await codeForOAuthClient(server(), clientId, who.session, {
          redirectUri,
        });
        let preflight = await supertest(server())
          .options('/_oauth-provider/token')
          .set('Host', serverURL.host)
          .set('Origin', 'http://localhost:6274')
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'content-type');
        assert.strictEqual(preflight.status, 204, 'its preflight is answered');
        let response = await tokenRequest(
          server(),
          {
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: OAUTH_TEST_CODE_VERIFIER,
            redirect_uri: redirectUri,
          },
          { origin: 'http://localhost:6274' },
        );
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(
          response.headers['access-control-allow-origin'],
          'http://localhost:6274',
        );
      });
    });

    module('the daily cleanup', function () {
      test('exchanging the code marks the grant and its client connected, once', async function (assert) {
        let { clientId, code } = await codeFor();
        let marks = async () =>
          (
            (await db().execute(
              `SELECT g.exchanged_at, c.last_connected_at
                 FROM oauth_provider_grants AS g
                 JOIN oauth_provider_dynamic_clients AS c
                   ON c.client_id = g.client_id
                WHERE g.client_id = $1`,
              { bind: [clientId] },
            )) as {
              exchanged_at: string | Date | null;
              last_connected_at: string | Date | null;
            }[]
          )[0];
        assert.deepEqual(
          await marks(),
          { exchanged_at: null, last_connected_at: null },
          'nothing is marked before the exchange',
        );
        let exchange = await exchangeOAuthCode(server(), clientId, code);
        assert.strictEqual(exchange.status, 200, exchange.text);
        let first = await marks();
        assert.ok(first.exchanged_at, 'the exchange marks the grant');
        assert.ok(first.last_connected_at, 'and its client');

        await db().execute(
          `UPDATE oauth_provider_grants
              SET exchanged_at = exchanged_at - interval '1 hour'`,
        );
        let refresh = await refreshOAuthTokens(
          server(),
          clientId,
          (exchange.body as OAuthTokenResponse).refresh_token!,
        );
        assert.strictEqual(refresh.status, 200, refresh.text);
        let later = await marks();
        assert.strictEqual(
          new Date(later.exchanged_at!).getTime(),
          new Date(first.exchanged_at!).getTime() - 60 * 60 * 1000,
          'a refresh leaves the first exchange as it was',
        );
      });

      test('a refresh token past its expiry is refused before the cleanup deletes it', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        await db().execute(
          `UPDATE oauth_provider_tokens SET expires_at = now() - interval '1 second'
            WHERE kind = 'RefreshToken'`,
        );
        let response = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(response.status, 400, response.text);
        assert.strictEqual(response.body.error, 'invalid_grant');
        assert.strictEqual(
          (await tokenRows()).filter(({ kind }) => kind === 'RefreshToken')
            .length,
          1,
          'the row is still there',
        );
        let [grant] = await grants();
        assert.false(grant.ended, 'and the grant is not ended');
      });

      test('a client the cleanup deleted is unknown, and can register again', async function (assert) {
        let { clientId, tokens } = await tokensFor();
        // As though the user disconnected the app 31 days ago.
        await db().execute(
          `UPDATE oauth_provider_grants
              SET ended_at = now() - interval '31 days', ended_reason = 'user'`,
        );
        await db().execute(
          `UPDATE oauth_provider_dynamic_clients
              SET created_at = now() - interval '62 days',
                  last_connected_at = now() - interval '61 days'`,
        );
        let deleted = await deleteExpiredOAuthProviderRows(db());
        assert.strictEqual(deleted.dynamicClients, 1, 'the client is deleted');

        let refresh = await refreshOAuthTokens(
          server(),
          clientId,
          tokens.refresh_token!,
        );
        assert.strictEqual(refresh.status, 401, refresh.text);
        assert.strictEqual(
          refresh.body.error,
          'invalid_client',
          'the token endpoint no longer knows the client',
        );

        let authorize = await supertest(server())
          .get(
            `/_oauth-provider/auth?${new URLSearchParams({
              client_id: clientId,
              response_type: 'code',
              redirect_uri: OAUTH_TEST_WEB_REDIRECT_URI,
              scope: 'boxel:read',
              resource: OAUTH_TEST_MCP,
              code_challenge: OAUTH_TEST_CODE_CHALLENGE,
              code_challenge_method: 'S256',
            })}`,
          )
          .set('Host', OAUTH_TEST_SERVER_URL.host);
        assert.strictEqual(authorize.status, 303, authorize.text);
        let reference = new URL(authorize.headers.location).searchParams.get(
          'error',
        );
        assert.ok(reference, 'authorization ends on the error page');
        let details = await supertest(server())
          .get(`/_oauth-provider/error/${reference}`)
          .set('Host', OAUTH_TEST_SERVER_URL.host)
          .set('Origin', testOAuthSecureOriginURL.origin);
        assert.strictEqual(
          details.body.reason,
          'unknown-client',
          'which says the client is unknown',
        );

        let again = await tokensFor();
        assert.notStrictEqual(again.clientId, clientId, 'a new client ID');
        assert.ok(again.tokens.access_token, 'which connects as before');
      });
    });
  });

  module('with tight limits', function (hooks) {
    let state = setupProvider(hooks, {
      tokenLimit: {
        perGrant: { requests: 3, windowSeconds: 3600 },
        failures: {
          perAddress: { requests: 3, windowSeconds: 600 },
          perNetwork: { requests: 1000, windowSeconds: 600 },
          overall: { requests: 1000, windowSeconds: 600 },
          alertAfter: 999,
        },
      },
    });
    let server = () => state.server!;
    let db = () => state.db!;

    async function tokensFor() {
      let clientId = await registerOAuthClient(server());
      let matrixId = randomMatrixId('limit');
      await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      let code = await codeForOAuthClient(
        server(),
        clientId,
        await secureSessionAuth(db(), matrixId),
      );
      let response = await exchangeOAuthCode(server(), clientId, code);
      return {
        clientId,
        refreshToken: response.body.refresh_token as string,
      };
    }

    test('a grant over its limit is refused while another is not', async function (assert) {
      let a = await tokensFor();
      let b = await tokensFor();
      let token = a.refreshToken;
      for (let i = 0; i < 2; i++) {
        let response = await refreshOAuthTokens(server(), a.clientId, token);
        assert.strictEqual(response.status, 200, `refresh ${i + 1} of grant A`);
        token = response.body.refresh_token;
      }
      let over = await refreshOAuthTokens(server(), a.clientId, token);
      assert.strictEqual(over.status, 429, 'grant A is over its limit');
      assert.ok(over.headers['retry-after'], 'with when to try again');
      let other = await refreshOAuthTokens(
        server(),
        b.clientId,
        b.refreshToken,
      );
      assert.strictEqual(other.status, 200, 'grant B is not');
    });

    test('a used refresh token presented over its grant’s limit still ends the grant', async function (assert) {
      let a = await tokensFor();
      let first = await refreshOAuthTokens(
        server(),
        a.clientId,
        a.refreshToken,
      );
      let second = await refreshOAuthTokens(
        server(),
        a.clientId,
        first.body.refresh_token,
      );
      assert.strictEqual(second.status, 200, 'the grant has used its limit');
      let replay = await refreshOAuthTokens(
        server(),
        a.clientId,
        a.refreshToken,
      );
      assert.strictEqual(replay.status, 400, 'a replay is not just limited');
      assert.strictEqual(replay.body.error, 'invalid_grant');
      let [grant] = (await db().execute(
        `SELECT ended_reason FROM oauth_provider_grants`,
      )) as { ended_reason: string | null }[];
      assert.strictEqual(grant.ended_reason, 'reuse', 'it ends the grant');
    });

    test('a code sent without its verifier counts against the address, not its grant', async function (assert) {
      let clientId = await registerOAuthClient(server());
      let matrixId = randomMatrixId('limit');
      await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      let code = await codeForOAuthClient(
        server(),
        clientId,
        await secureSessionAuth(db(), matrixId),
      );
      // As many as the grant's limit, as someone who saw the code in the
      // redirect URL could send.
      for (let i = 0; i < 3; i++) {
        let response = await exchangeOAuthCode(server(), clientId, code, {
          verifier: `wrong-verifier-${i}`.padEnd(64, 'x'),
        });
        assert.strictEqual(response.status, 400, `guess ${i + 1}`);
      }
      let limited = await exchangeOAuthCode(server(), clientId, code, {
        verifier: 'wrong-verifier-4'.padEnd(64, 'x'),
      });
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let exchanged = await exchangeOAuthCode(server(), clientId, code);
      assert.strictEqual(
        exchanged.status,
        200,
        "the client's own exchange still goes through",
      );
    });

    test('a used code presented without its verifier over its grant’s limit leaves the grant live', async function (assert) {
      let clientId = await registerOAuthClient(server());
      let matrixId = randomMatrixId('limit');
      await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      let code = await codeForOAuthClient(
        server(),
        clientId,
        await secureSessionAuth(db(), matrixId),
      );
      let exchanged = await exchangeOAuthCode(server(), clientId, code);
      let token = exchanged.body.refresh_token as string;
      for (let i = 0; i < 2; i++) {
        token = (await refreshOAuthTokens(server(), clientId, token)).body
          .refresh_token;
      }
      let replay = await exchangeOAuthCode(server(), clientId, code, {
        verifier: 'wrong-verifier'.padEnd(64, 'x'),
      });
      assert.strictEqual(replay.status, 400, 'it is refused');
      let [grant] = (await db().execute(
        `SELECT ended_reason FROM oauth_provider_grants`,
      )) as { ended_reason: string | null }[];
      assert.strictEqual(grant.ended_reason, null, 'and the grant stays');
      let withVerifier = await exchangeOAuthCode(server(), clientId, code);
      assert.strictEqual(withVerifier.status, 400, 'with its verifier');
      [grant] = (await db().execute(
        `SELECT ended_reason FROM oauth_provider_grants`,
      )) as { ended_reason: string | null }[];
      assert.strictEqual(grant.ended_reason, 'reuse', 'it ends the grant');
    });

    async function failThrice(clientId: string) {
      for (let i = 0; i < 3; i++) {
        let response = await refreshOAuthTokens(
          server(),
          clientId,
          `not-a-token-${i}`,
        );
        if (response.status !== 400) {
          throw new Error(`failure ${i + 1} was answered ${response.status}`);
        }
      }
    }

    test("an address that keeps failing is refused, but a known grant's refresh from it is not", async function (assert) {
      let known = await tokensFor();
      await failThrice(known.clientId);
      let refused = await refreshOAuthTokens(
        server(),
        known.clientId,
        'not-a-token',
      );
      assert.strictEqual(
        refused.status,
        429,
        'another unknown token is refused',
      );
      let refresh = await refreshOAuthTokens(
        server(),
        known.clientId,
        known.refreshToken,
      );
      assert.strictEqual(
        refresh.status,
        200,
        "a known grant's refresh from the same address goes through",
      );
    });

    test("a known grant's refusals don't count against its address", async function (assert) {
      let known = await tokensFor();
      await db().execute(`UPDATE oauth_provider_grants SET expires_at = now()`);
      // Two refusals of the grant's own, within its limit of three with the
      // code exchange.
      for (let i = 0; i < 2; i++) {
        let response = await tokenRequest(server(), {
          grant_type: 'refresh_token',
          client_id: known.clientId,
          refresh_token: known.refreshToken,
        });
        assert.strictEqual(response.status, 400, `refusal ${i + 1}`);
      }
      // The address still has all three of its failures, so three unknown
      // tokens are each refused by the library, not by the limit.
      await failThrice(known.clientId);
      let fourth = await refreshOAuthTokens(
        server(),
        known.clientId,
        'not-a-token',
      );
      assert.strictEqual(fourth.status, 429, 'and only then is it limited');
    });

    test("a page the client may call from can read Boxel's own refusals", async function (assert) {
      let redirectUri = 'http://localhost:6274/oauth/callback';
      let clientId = await registerOAuthClient(server(), { redirectUri });
      await failThrice(clientId);
      let refused = await tokenRequest(
        server(),
        {
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: 'not-a-token',
        },
        { origin: 'http://localhost:6274' },
      );
      assert.strictEqual(refused.status, 429);
      assert.strictEqual(
        refused.headers['access-control-allow-origin'],
        'http://localhost:6274',
      );
      assert.true(
        /retry-after/i.test(refused.headers['access-control-expose-headers']),
        'with Retry-After readable',
      );
      let elsewhere = await tokenRequest(
        server(),
        {
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: 'not-a-token',
        },
        { origin: 'https://elsewhere.example.test' },
      );
      assert.strictEqual(
        elsewhere.headers['access-control-allow-origin'],
        undefined,
        'and a page elsewhere cannot',
      );
    });

    // A body sent as written, which `tokenRequest` would encode.
    function tokenWithBody(
      body: string,
      contentType = 'application/x-www-form-urlencoded',
    ) {
      return supertest(server())
        .post('/_oauth-provider/token')
        .set('Host', OAUTH_TEST_SERVER_URL.host)
        .set('Content-Type', contentType)
        .send(body);
    }

    test('a form whose Content-Type the library accepts is read as a form, so its refresh counts against its grant', async function (assert) {
      let known = await tokensFor();
      await failThrice(known.clientId);
      let token = known.refreshToken;
      // Content-Types the library reads as a form, and the realm server's
      // own Koa doesn't.
      for (let contentType of [
        'application/x-www-form-urlencoded;',
        'application/x-www-form-urlencoded; charset=utf-8;',
      ]) {
        let response = await tokenWithBody(
          new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: known.clientId,
            refresh_token: token,
          }).toString(),
          contentType,
        );
        assert.strictEqual(response.status, 200, contentType);
        token = response.body.refresh_token;
      }
      let over = await refreshOAuthTokens(server(), known.clientId, token);
      assert.strictEqual(
        over.status,
        429,
        "and the grant's limit counted both refreshes",
      );
    });

    test('a body that names a live refresh token the library does not act on counts as a failed attempt', async function (assert) {
      let known = await tokensFor();
      let live = encodeURIComponent(known.refreshToken);
      let client = encodeURIComponent(known.clientId);
      let bodies = {
        // The library reads the first parameter as `?grant_type`.
        'a ?-prefixed body': `?grant_type=refresh_token&refresh_token=${live}&client_id=${client}`,
        'a repeated refresh_token': `grant_type=refresh_token&refresh_token=${live}&refresh_token=not-a-token&client_id=${client}`,
        'a repeated client_id': `grant_type=refresh_token&refresh_token=${live}&client_id=${client}&client_id=${client}`,
      };
      for (let [label, body] of Object.entries(bodies)) {
        let response = await tokenWithBody(body);
        assert.strictEqual(response.status, 400, label);
      }
      let limited = await refreshOAuthTokens(
        server(),
        known.clientId,
        'not-a-token',
      );
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let refresh = await refreshOAuthTokens(
        server(),
        known.clientId,
        known.refreshToken,
      );
      assert.strictEqual(
        refresh.status,
        200,
        "the grant's own limit is untouched, and its refresh token unused",
      );
    });

    test('a body too large to read counts as a failed attempt', async function (assert) {
      let known = await tokensFor();
      let body = `grant_type=refresh_token&refresh_token=${encodeURIComponent(
        known.refreshToken,
      )}&client_id=${encodeURIComponent(known.clientId)}&pad=${'x'.repeat(
        9 * 1024,
      )}`;
      for (let i = 0; i < 3; i++) {
        let response = await tokenWithBody(body);
        assert.strictEqual(response.status, 400, `too large ${i + 1}`);
        assert.strictEqual(response.body.error, 'invalid_request');
      }
      let limited = await tokenWithBody(body);
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let refresh = await refreshOAuthTokens(
        server(),
        known.clientId,
        known.refreshToken,
      );
      assert.strictEqual(
        refresh.status,
        200,
        "the grant's own limit is untouched, and its refresh token unused",
      );
    });

    test('a body too large to read is answered while the client is still sending it', async function (assert) {
      let { port } = server().address() as AddressInfo;
      let outcome = await new Promise<number | string>((resolve) => {
        let request = httpRequest({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/_oauth-provider/token',
          headers: {
            Host: OAUTH_TEST_SERVER_URL.host,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        });
        request.on('response', (response) => {
          response.resume();
          resolve(response.statusCode ?? 'no status');
          request.destroy();
        });
        request.on('error', (error: NodeJS.ErrnoException) =>
          resolve(error.code ?? error.message),
        );
        // More than the limit, with the rest of the body still to come.
        request.write(`grant_type=refresh_token&pad=${'x'.repeat(16 * 1024)}`);
      });
      assert.strictEqual(outcome, 400);
    });

    async function codeFor(clientId: string) {
      let matrixId = randomMatrixId('limit');
      await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      return codeForOAuthClient(
        server(),
        clientId,
        await secureSessionAuth(db(), matrixId),
      );
    }

    test('a code exchange whose body the library refuses counts as a failed attempt', async function (assert) {
      let clientId = await registerOAuthClient(server());
      let code = await codeFor(clientId);
      let client = encodeURIComponent(clientId);
      let live = encodeURIComponent(code);
      let verifier = encodeURIComponent(OAUTH_TEST_CODE_VERIFIER);
      let redirect = encodeURIComponent(OAUTH_TEST_WEB_REDIRECT_URI);
      let bodies = {
        'a repeated code': `grant_type=authorization_code&code=${live}&code=not-a-code&code_verifier=${verifier}&redirect_uri=${redirect}&client_id=${client}`,
        'a repeated code_verifier': `grant_type=authorization_code&code=${live}&code_verifier=${verifier}&code_verifier=${verifier}&redirect_uri=${redirect}&client_id=${client}`,
        'no client_id': `grant_type=authorization_code&code=${live}&code_verifier=${verifier}&redirect_uri=${redirect}`,
      };
      for (let [label, body] of Object.entries(bodies)) {
        let response = await tokenWithBody(body);
        assert.strictEqual(response.status, 400, label);
      }
      let limited = await exchangeOAuthCode(server(), clientId, 'not-a-code');
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let exchanged = await exchangeOAuthCode(server(), clientId, code);
      assert.strictEqual(
        exchanged.status,
        200,
        "the grant's own limit is untouched, and its code unused",
      );
    });

    test("a code sent with another client's id or another redirect URI counts as a failed attempt", async function (assert) {
      let clientId = await registerOAuthClient(server());
      let otherClientId = await registerOAuthClient(server());
      let code = await codeFor(clientId);
      let attempts = [
        exchangeOAuthCode(server(), otherClientId, code),
        exchangeOAuthCode(server(), clientId, code, {
          redirectUri: 'https://elsewhere.example.test/callback',
        }),
        exchangeOAuthCode(server(), clientId, code, {
          redirectUri: 'https://elsewhere.example.test/other',
        }),
      ];
      for (let [i, attempt] of attempts.entries()) {
        assert.strictEqual((await attempt).status, 400, `attempt ${i + 1}`);
      }
      let limited = await exchangeOAuthCode(server(), clientId, 'not-a-code');
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let exchanged = await exchangeOAuthCode(server(), clientId, code);
      assert.strictEqual(
        exchanged.status,
        200,
        "the grant's own limit is untouched, and its code unused",
      );
    });

    test("a refresh token sent with another client's id counts as a failed attempt, and never ends its grant", async function (assert) {
      let known = await tokensFor();
      let other = await tokensFor();
      for (let i = 0; i < 3; i++) {
        let response = await refreshOAuthTokens(
          server(),
          other.clientId,
          known.refreshToken,
        );
        assert.strictEqual(response.status, 400, `attempt ${i + 1}`);
      }
      let limited = await refreshOAuthTokens(
        server(),
        other.clientId,
        known.refreshToken,
      );
      assert.strictEqual(limited.status, 429, 'the address is limited');
      let refresh = await refreshOAuthTokens(
        server(),
        known.clientId,
        known.refreshToken,
      );
      assert.strictEqual(
        refresh.status,
        200,
        "the grant's own limit is untouched, and its refresh token unused",
      );
    });
  });

  module('with the default limits', function (hooks) {
    // The grant's bucket refills on the server's clock, which is faked from
    // before the server starts, since its rate-limit store reads the clock
    // it finds then. It moves only when a test moves it.
    let clock: sinon.SinonFakeTimers;
    hooks.beforeEach(function () {
      clock = sinon.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    });
    hooks.afterEach(function () {
      clock.restore();
    });
    let state = setupProvider(hooks, { tokenLimit: DEFAULT_TOKEN_LIMIT });
    let server = () => state.server!;
    let db = () => state.db!;

    test('a grant can refresh before every tool call the MCP server admits', async function (assert) {
      // As fast as one connection's tool calls go: a full bucket at once,
      // then one each time the bucket refills one.
      let { burst, refillPerMinute } = DEFAULT_LIMITS.rate.call;
      let refillMs = 60_000 / refillPerMinute;
      let clientId = await registerOAuthClient(server());
      let matrixId = randomMatrixId('pace');
      await insertUser(db(), matrixId, `cus_${matrixId}`, null);
      let code = await codeForOAuthClient(
        server(),
        clientId,
        await secureSessionAuth(db(), matrixId),
      );
      let exchanged = await exchangeOAuthCode(server(), clientId, code);
      assert.strictEqual(exchanged.status, 200, 'connected');
      let token: string = exchanged.body.refresh_token;
      let refresh = async () => {
        let response = await refreshOAuthTokens(server(), clientId, token);
        if (response.status === 200) {
          token = response.body.refresh_token;
        }
        return response.status;
      };
      // The code exchange took one of the grant's tokens, which has refilled
      // by the time the user first asks for something.
      clock.tick(refillMs);

      let atOnce: number[] = [];
      for (let i = 0; i < burst; i++) {
        atOnce.push(await refresh());
      }
      assert.deepEqual(atOnce, Array(burst).fill(200), 'a full bucket at once');

      let paced: number[] = [];
      for (let i = 0; i < burst; i++) {
        clock.tick(refillMs);
        paced.push(await refresh());
      }
      assert.deepEqual(
        paced,
        Array(burst).fill(200),
        'then one each refill, as long as the calls go on',
      );

      assert.strictEqual(
        await refresh(),
        429,
        'and no faster than the tool calls may go',
      );
    });
  });

  module('with a tight network limit', function (hooks) {
    let state = setupProvider(hooks, {
      tokenLimit: {
        perGrant: { requests: 1000, windowSeconds: 3600 },
        failures: {
          perAddress: { requests: 1000, windowSeconds: 600 },
          perNetwork: { requests: 3, windowSeconds: 600 },
          overall: { requests: 1000, windowSeconds: 600 },
          alertAfter: 999,
        },
      },
    });

    test("failures count against the address's network as well as the address", async function (assert) {
      let clientId = await registerOAuthClient(state.server!);
      for (let i = 0; i < 3; i++) {
        let response = await refreshOAuthTokens(
          state.server!,
          clientId,
          `not-a-token-${i}`,
        );
        assert.strictEqual(response.status, 400, `failure ${i + 1}`);
      }
      let limited = await refreshOAuthTokens(
        state.server!,
        clientId,
        'not-a-token',
      );
      assert.strictEqual(
        limited.status,
        429,
        "the network is limited while the address isn't",
      );
    });
  });
});
