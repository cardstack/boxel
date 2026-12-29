import QUnit from 'qunit';
const { module, test } = QUnit;
import { randomBytes } from 'node:crypto';
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
import { dirSync } from 'tmp';

const { copySync, ensureDirSync } = fsExtra;
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  fetchSessionRoom,
  ri,
  rri,
  SupportedMimeType,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
} from '@cardstack/runtime-common';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import { createAutomationRun } from '@cardstack/runtime-common/automation-runs';
import sinon from 'sinon';
import {
  closeServer,
  createVirtualNetwork,
  ensureMatrixAdminUser,
  fixtureDir,
  insertProxyEndpoints,
  matrixRegistrationSecret,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  runTestRealmServer,
  setupDB,
  setupSecretsKeyring,
  setupTestDatabaseTemplate,
  waitUntil,
} from './helpers/index.ts';
import {
  addToCreditsLedger,
  getLedgerEntries,
} from '@cardstack/billing/billing-queries';
import { AllowedProxyDestinations } from '../lib/allowed-proxy-destinations.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { logoutMatrixAccessToken, registerUser } from '../synapse.ts';
import {
  OAUTH_TEST_ISSUER,
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  ROOMY_LIMIT,
  ROOMY_TOKEN_LIMIT,
  mintOAuthToken,
} from './helpers/oauth-provider-flow.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import {
  endGrant,
  revokeUserOAuthGrants,
} from '../lib/oauth-provider/grants.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { oauthEvents } from './helpers/oauth-provider-events.ts';
import {
  boxelApiResource,
  buildRegistry,
  type OAuthRoute,
} from '../lib/oauth-provider/registry.ts';
import {
  registerListUser,
  setWorkspaceListOf,
} from './helpers/workspace-list.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import jwt from 'jsonwebtoken';
import {
  oauthTabTokenSecret,
  type OAuthTabPurpose,
} from '@cardstack/runtime-common/oauth-tab-token';
import { buildCreateOAuthTabAuth } from '../lib/oauth-tab-token.ts';

// The Boxel API (ADR 021): the realm and realm-server routes Boxel's own apps
// call with an OAuth access token. Its tokens are minted here straight into
// the provider's tables, since only a pre-registered client may get one and
// the flow for one is tested with the provider.

const BOXEL_API = OAUTH_TEST_ISSUER;
const REALM_URL = OAUTH_TEST_SERVER_URL.href;
const OWNER = '@oauth-owner:localhost';
const READER = '@oauth-reader:localhost';
const STRANGER = '@oauth-stranger:localhost';
// The card a realm's policy pointer names in the tests of the policy guard.
// The guard refuses a write to the path the pointer names whatever the card
// there is, so it needn't be a RealmPolicy, which the catalog defines.
const POLICY_CARD_URL = `${REALM_URL}policy`;
const CARD_DEF = {
  module: 'https://cardstack.com/base/card-api',
  name: 'CardDef',
};

interface Started {
  server: Server;
  realm: Realm;
  app: { middleware: unknown[] };
}

async function start({
  dbAdapter,
  publisher,
  runner,
}: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Started> {
  let realmsRootPath = join(dirSync().name, 'realm_server_oauth_boxel_api');
  let testRealmDir = join(realmsRootPath, 'root');
  ensureDirSync(testRealmDir);
  copySync(fixtureDir('simple'), testRealmDir);
  let { testRealmHttpServer, testRealm, testRealmServer } =
    await runTestRealmServer({
      virtualNetwork: createVirtualNetwork(),
      testRealmDir,
      realmsRootPath,
      realmURL: OAUTH_TEST_SERVER_URL,
      permissions: {
        [OWNER]: ['read', 'write', 'realm-owner'],
        [READER]: ['read'],
      },
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      secureOriginURL: testOAuthSecureOriginURL,
      clientAddress: { trustedProxyHops: 0, infraAddresses: [] },
      oauthProvider: testOAuthProviderConfig(),
      oauthNewClientLimit: ROOMY_LIMIT,
      oauthAuthorizationLimit: ROOMY_LIMIT,
      oauthTokenLimit: ROOMY_TOKEN_LIMIT,
    });
  return {
    server: testRealmHttpServer,
    realm: testRealm,
    app: testRealmServer.app,
  };
}

function succeeded(response: { status: number }): boolean {
  return response.status >= 200 && response.status < 300;
}

function refusedAsClientError(response: { status: number }): boolean {
  return response.status >= 400 && response.status < 500;
}

module(basename(import.meta.filename), function (hooks) {
  let started: Started | undefined;
  let dbAdapter: PgAdapter;
  let userIds: Record<string, string>;

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => closeServer(built.server);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (db, publisher, runner) => {
      dbAdapter = db;
      started = await start({ dbAdapter: db, publisher, runner });
      userIds = {};
      // The realm server may hold an account already, or be writing one, for
      // a user its realm's permissions name.
      for (let user of [OWNER, READER, STRANGER]) {
        let [{ id }] = (await dbAdapter.execute(
          `INSERT INTO users (matrix_user_id) VALUES ($1)
             ON CONFLICT (matrix_user_id)
             DO UPDATE SET matrix_user_id = EXCLUDED.matrix_user_id
             RETURNING id`,
          { bind: [user] },
        )) as { id: string }[];
        userIds[user] = id;
      }
    },
    afterEach: async () => {
      if (started) {
        await closeServer(started.server);
        started = undefined;
      }
    },
  });

  // An access token as the provider stores one, on a grant of its own.
  function oauthToken(
    user: string,
    {
      scope = 'boxel:read boxel:write',
      resource = BOXEL_API,
    }: { scope?: string; resource?: string } = {},
  ): Promise<{ token: string; grantId: string }> {
    return mintOAuthToken(dbAdapter, {
      userId: userIds[user],
      resource,
      scope,
    });
  }

  // A tab token as `/_run-command` or a capture mints one, for the realm
  // under test, on a grant of its own for `resource`. The token's own
  // resource claim is `claimResource`: the grant's resource unless a test
  // says otherwise, and none at all when a test gives it as undefined.
  async function tabToken(
    user: string,
    {
      scope = 'boxel:read boxel:write',
      purpose = 'run-command',
      lifetimeSeconds,
      realm = REALM_URL,
      resource = BOXEL_API,
      ...rest
    }: {
      scope?: string;
      purpose?: OAuthTabPurpose;
      lifetimeSeconds?: number;
      realm?: string;
      resource?: string;
      claimResource?: string;
    } = {},
  ): Promise<{ token: string; grantId: string }> {
    let claimResource = 'claimResource' in rest ? rest.claimResource : resource;
    let { grantId } = await oauthToken(user, { scope, resource });
    let createOAuthTabAuth = buildCreateOAuthTabAuth(realmSecretSeed, {
      realmServerURL: REALM_URL,
      ...(lifetimeSeconds !== undefined
        ? { lifetimeSeconds: () => lifetimeSeconds }
        : {}),
    });
    let sessions = JSON.parse(
      createOAuthTabAuth({
        userId: user,
        permissions: { [realm]: ['read', 'write', 'realm-owner'] },
        grantId,
        ...(claimResource ? { resource: claimResource } : {}),
        scopes: scope.split(' '),
        purpose,
        permissionCeiling: 'write',
      }),
    ) as Record<string, string>;
    return { token: sessions[realm], grantId };
  }

  // A realm at the test URL is matched by the request's `Host`.
  function request() {
    let agent = supertest(started!.server);
    let withHost =
      (method: 'get' | 'post' | 'patch' | 'delete' | 'put') => (path: string) =>
        agent[method](path).set('Host', OAUTH_TEST_SERVER_URL.host);
    return {
      get: withHost('get'),
      post: withHost('post'),
      patch: withHost('patch'),
      delete: withHost('delete'),
      put: withHost('put'),
    };
  }

  // Reads and writes go through card source: a card at the test realm's URL
  // can't be indexed, since the stack's renderer can't reach port 0.
  function readCard(token: string) {
    return request()
      .get('/person-1.json')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', `Bearer ${token}`);
  }

  function federatedInfo(token: string) {
    return request()
      .post('/_federated-info')
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Authorization', `Bearer ${token}`)
      .send({ realms: [REALM_URL] });
  }

  function archivedRealms(token: string) {
    return request()
      .get('/_archived-realms')
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', `Bearer ${token}`);
  }

  function patchCard(token: string) {
    return writeSource(token, '/notes.md', '# Changed');
  }

  function writeSource(token: string, path: string, content: string) {
    return request()
      .post(path)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', SupportedMimeType.CardSource)
      .set('Authorization', `Bearer ${token}`)
      .send(content);
  }

  function assertInvalidToken(
    assert: Assert,
    response: supertest.Response,
    label: string,
  ) {
    assert.strictEqual(response.status, 401, `${label}: ${response.text}`);
    assert.true(
      /error="invalid_token"/.test(response.headers['www-authenticate'] ?? ''),
      `${label}: the challenge says invalid_token`,
    );
  }

  module('a Boxel API token', function () {
    test('reads a realm as its user, with that user’s permissions', async function (assert) {
      let { token } = await oauthToken(READER, { scope: 'boxel:read' });
      let response = await readCard(token);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(
        JSON.parse(response.text).data.attributes.firstName,
        'Mango',
      );

      let stranger = await oauthToken(STRANGER, { scope: 'boxel:read' });
      let refused = await readCard(stranger.token);
      assert.strictEqual(
        refused.status,
        403,
        'a user who may not read the realm is refused as that user',
      );
    });

    test('passes the realm server’s session check as its user', async function (assert) {
      let { token } = await oauthToken(OWNER, { scope: 'boxel:read' });
      let response = await archivedRealms(token);
      assert.strictEqual(response.status, 200, response.text);
    });

    test('passes the federated endpoints’ check as its user', async function (assert) {
      let { token } = await oauthToken(READER, { scope: 'boxel:read' });
      let response = await federatedInfo(token);
      assert.strictEqual(response.status, 200, response.text);

      let stranger = await oauthToken(STRANGER, { scope: 'boxel:read' });
      let refused = await federatedInfo(stranger.token);
      assert.strictEqual(refused.status, 403, refused.text);
    });

    test('writes to a realm with boxel:write, as a user who may write', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let response = await patchCard(token);
      assert.true(succeeded(response), `${response.status} ${response.text}`);
      let written = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(written.text, '# Changed');
    });

    test('never writes more than its user may', async function (assert) {
      let { token } = await oauthToken(READER);
      let response = await patchCard(token);
      assert.strictEqual(response.status, 403, response.text);
      assert.false(
        /insufficient_scope/.test(response.headers['www-authenticate'] ?? ''),
        'refused for the user’s permissions, not the token’s scopes',
      );
    });
  });

  module('a boxel:read token', function () {
    test('can’t write to a realm', async function (assert) {
      let { token } = await oauthToken(OWNER, { scope: 'boxel:read' });
      let response = await patchCard(token);
      assert.strictEqual(response.status, 403, response.text);
      assert.true(
        /error="insufficient_scope"/.test(
          response.headers['www-authenticate'] ?? '',
        ),
        response.headers['www-authenticate'],
      );
      assert.true(
        /scope="boxel:read boxel:write"/.test(
          response.headers['www-authenticate'] ?? '',
        ),
        'the challenge names the scope the token holds plus the one that would admit it',
      );
      let unwritten = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(unwritten.status, 404, 'nothing was written');
    });

    test('each refusal is an event naming its client, grant and user by pseudonym, and the route it was refused at', async function (assert) {
      let { token, grantId } = await oauthToken(OWNER, { scope: 'boxel:read' });
      let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
        await patchCard(token);
        await request()
          .get('/_user')
          .set('Accept', 'application/json')
          .set('Authorization', `Bearer ${token}`);
      });
      let expected = {
        resource: 'Boxel API',
        client: 'boxel-cli',
        grant: pseudonym(grantId),
        user: pseudonym(userIds[OWNER]),
      };
      assert.deepEqual(
        oauthEvents(lines)
          .filter(({ event }) => event === 'resource-refused')
          .map(({ reason, resource, client, grant, user, route }) => ({
            reason,
            resource,
            client,
            grant,
            user,
            route,
          })),
        [
          {
            reason: 'insufficient-scope',
            ...expected,
            route: 'POST <realm>/.*',
          },
          { reason: 'route-not-mapped', ...expected, route: 'GET /_user' },
        ],
        'the realm and the realm server each record theirs',
      );
    });

    test('can’t reach a realm-server write', async function (assert) {
      let { token } = await oauthToken(OWNER, { scope: 'boxel:read' });
      let response = await request()
        .post('/_create-realm')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      assert.strictEqual(response.status, 403, response.text);
      assert.true(
        /scope="boxel:read boxel:write"/.test(
          response.headers['www-authenticate'] ?? '',
        ),
        'the challenge names the scope the token holds plus the one that would admit it',
      );
      assert.deepEqual(
        response.body,
        { error: 'insufficient_scope', scope: 'boxel:read boxel:write' },
        'the body names the same scopes',
      );
    });
  });

  module('the caller’s workspace list', function () {
    test('a boxel:read token reads its user’s workspace list and display name', async function (assert) {
      await ensureMatrixAdminUser();
      let user = await registerListUser('oauth-list');
      await setWorkspaceListOf(user, ['https://elsewhere.example/a/']);
      let [{ id }] = (await dbAdapter.execute(
        `INSERT INTO users (matrix_user_id) VALUES ($1) RETURNING id`,
        { bind: [user.userId] },
      )) as { id: string }[];
      userIds[user.userId] = id;
      let { token } = await oauthToken(user.userId, { scope: 'boxel:read' });

      let list = await request()
        .get('/_user-realms')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(list.status, 200, list.text);
      assert.deepEqual(list.body.data.attributes.realms, [
        'https://elsewhere.example/a/',
      ]);

      let name = await request()
        .get('/_user-display-name')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(name.status, 200, name.text);
      assert.strictEqual(
        name.body.data.attributes.displayName,
        user.displayName,
      );
    });
  });

  module('what a Boxel API token never reaches', function () {
    test('realm-server routes for keys, secure sessions, token minting and more refuse it as an unknown token', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let routes: ['get' | 'post' | 'delete' | 'put', string][] = [
        // Key management, reads included.
        ['get', '/_user-keys'],
        ['post', '/_user-keys'],
        ['get', '/_user-keys/a-key'],
        ['post', '/_key-write-tickets'],
        ['get', '/_key-shares'],
        ['get', '/_key-shares/a-share/usage'],
        ['post', '/_key-bindings/batch'],
        ['delete', '/_user-key-grants/a-grant'],
        ['post', '/_key-policy-notices/read'],
        // Secure sessions and the secure window.
        ['post', '/_secure-session/login-token'],
        ['post', '/_secure-session/handoff-token'],
        ['post', '/_secure-session/renewal'],
        ['delete', '/_secure-sessions'],
        ['post', '/_secure-window/context'],
        ['get', '/_secure-window/realms'],
        // Minting a token.
        ['post', '/_realm-auth'],
        ['post', '/_editable-published-realms'],
        // Connecting other services.
        ['get', '/_oauth/clients'],
        ['post', '/_oauth/connections'],
        // Routes no scope maps.
        ['get', '/_user'],
        ['post', '/_stripe-session'],
        ['post', '/_prerender-card'],
        ['post', '/_incoming-webhooks'],
        ['get', '/_public-realms'],
      ];
      for (let [method, path] of routes) {
        let response = await request()
          [method](path)
          .set('Accept', 'application/json')
          .set('Authorization', `Bearer ${token}`);
        assertInvalidToken(assert, response, `${method.toUpperCase()} ${path}`);
      }
    });

    test('routes that check a token their own way refuse it', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let routes: ['get' | 'post', string][] = [
        ['post', '/_server-session'],
        ['post', '/_delegate-session'],
        ['post', '/_diagnostic-render-token'],
        ['get', '/_data-keys'],
        ['get', '/_system-keys'],
        ['get', '/_platform-oauth-clients/a-client'],
        ['get', `/_download-realm?realm=${encodeURIComponent(REALM_URL)}`],
        ['get', '/_oauth-provider/connections'],
      ];
      for (let [method, path] of routes) {
        let response = await request()
          [method](path)
          .set('Accept', 'application/json')
          .set('Authorization', `Bearer ${token}`);
        assert.true(
          refusedAsClientError(response),
          `${method.toUpperCase()} ${path} is refused: ${response.status}`,
        );
      }
    });

    test('a realm’s session, permissions and signed capture URLs refuse it as an unknown token', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let session = await request()
        .post('/_session')
        .set('Accept', SupportedMimeType.Session)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      assertInvalidToken(assert, session, '_session');
      let permissions = await request()
        .get('/_permissions')
        .set('Accept', SupportedMimeType.Permissions)
        .set('Authorization', `Bearer ${token}`);
      assertInvalidToken(assert, permissions, 'GET _permissions');
      let changePermissions = await request()
        .patch('/_permissions')
        .set('Accept', SupportedMimeType.Permissions)
        .set('Authorization', `Bearer ${token}`)
        .send({ data: { id: REALM_URL, type: 'permissions', attributes: {} } });
      assertInvalidToken(assert, changePermissions, 'PATCH _permissions');
      let signed = await request()
        .post('/_sign-capture-urls')
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', `Bearer ${token}`)
        .send({ urls: [] });
      assertInvalidToken(assert, signed, '_sign-capture-urls');
    });

    test('a realm.json write that changes the policy pointer, the config or the card’s type is refused, and other edits are not', async function (assert) {
      let { token } = await oauthToken(OWNER);
      await started!.realm.write(
        'realm.json',
        realmConfigCardJSON({ name: 'Test Workspace' }),
      );
      let renamed = await writeSource(
        token,
        '/realm.json',
        realmConfigCardJSON({ name: 'Renamed' }),
      );
      assert.true(
        succeeded(renamed),
        `a name change is accepted: ${renamed.status} ${renamed.text}`,
      );
      let refused: [string, string][] = [
        [
          'the policy pointer',
          realmConfigCardJSON({ name: 'Renamed', policy: POLICY_CARD_URL }),
        ],
        [
          'the config',
          realmConfigCardJSON({ name: 'Renamed', config: { anything: true } }),
        ],
        [
          'the card’s type',
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { cardInfo: { name: 'Renamed' } },
              meta: {
                adoptsFrom: { module: `${REALM_URL}my-config`, name: 'Mine' },
              },
            },
          }),
        ],
        ['a document the realm can’t read', 'not json'],
      ];
      for (let [label, content] of refused) {
        let response = await writeSource(token, '/realm.json', content);
        assert.strictEqual(
          response.status,
          403,
          `a source write changing ${label}: ${response.text}`,
        );
      }
      let atomic = await request()
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`)
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './realm.json',
                data: JSON.parse(
                  realmConfigCardJSON({
                    name: 'Renamed',
                    policy: POLICY_CARD_URL,
                  }),
                ).data,
              },
            ],
          }),
        );
      assert.strictEqual(
        atomic.status,
        403,
        `an /_atomic write changing the policy pointer: ${atomic.text}`,
      );
      let removal = await request()
        .delete('/realm.json')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(removal.status, 403, `removal: ${removal.text}`);
      let stored = JSON.parse(
        (await started!.realm.operationCore.readFileAsText('realm.json'))!,
      );
      assert.strictEqual(
        stored.data.attributes.cardInfo.name,
        'Renamed',
        'realm.json keeps the name change',
      );
      assert.strictEqual(
        stored.data.attributes.policy,
        undefined,
        'and has no policy pointer',
      );
    });

    test('a realm.json whose type is a RealmConfig subclass refuses every change, since the subclass may compute its config from any field', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let subclassConfig = (attributes: Record<string, unknown>) =>
        JSON.stringify({
          data: {
            type: 'card',
            attributes,
            meta: {
              adoptsFrom: { module: './computed-config', name: 'Computed' },
            },
          },
        });
      let original = subclassConfig({
        cardInfo: { name: 'Test Workspace' },
        mode: 'strict',
      });
      await started!.realm.write('realm.json', original);
      let refused: [string, string][] = [
        [
          'an attribute the subclass may read',
          subclassConfig({
            cardInfo: { name: 'Test Workspace' },
            mode: 'open',
          }),
        ],
        [
          'the name',
          subclassConfig({ cardInfo: { name: 'Renamed' }, mode: 'strict' }),
        ],
      ];
      for (let [label, content] of refused) {
        let response = await writeSource(token, '/realm.json', content);
        assert.strictEqual(
          response.status,
          403,
          `a source write changing ${label}: ${response.text}`,
        );
      }
      let unchanged = await writeSource(token, '/realm.json', original);
      assert.true(
        succeeded(unchanged),
        `rewriting the same document is accepted: ${unchanged.status} ${unchanged.text}`,
      );
      let stored = JSON.parse(
        (await started!.realm.operationCore.readFileAsText('realm.json'))!,
      );
      assert.deepEqual(
        stored.data.attributes,
        { cardInfo: { name: 'Test Workspace' }, mode: 'strict' },
        'realm.json is unchanged',
      );
    });

    test('no write route writes or removes the policy card the realm points at', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let policyCard = JSON.stringify({
        data: {
          type: 'card',
          attributes: { cardInfo: { name: 'Policy' } },
          meta: { adoptsFrom: CARD_DEF },
        },
      });
      await started!.realm.write(
        'realm.json',
        realmConfigCardJSON({
          name: 'Test Workspace',
          policy: POLICY_CARD_URL,
        }),
      );
      await started!.realm.write('policy.json', policyCard);
      let changed = JSON.parse(policyCard);
      changed.data.attributes.cardInfo.name = 'Taken';
      let authed = (req: supertest.Test) =>
        req.set('Authorization', `Bearer ${token}`);
      let attempts: [string, () => supertest.Test][] = [
        [
          'a source write',
          () => writeSource(token, '/policy.json', JSON.stringify(changed)),
        ],
        [
          'a binary upload',
          () =>
            authed(
              request()
                .post('/policy.json')
                .set('Accept', SupportedMimeType.OctetStream)
                .set('Content-Type', SupportedMimeType.OctetStream),
            ).send(Buffer.from(JSON.stringify(changed))),
        ],
        [
          'an /_atomic update',
          () =>
            authed(
              request()
                .post('/_atomic')
                .set('Accept', SupportedMimeType.JSONAPI),
            ).send(
              JSON.stringify({
                'atomic:operations': [
                  { op: 'update', href: './policy.json', data: changed.data },
                ],
              }),
            ),
        ],
        [
          'an /_operations update',
          () =>
            authed(
              request()
                .post('/_operations')
                .set('Accept', SupportedMimeType.BoxelOperations)
                .set('Content-Type', SupportedMimeType.BoxelOperations),
            ).send(
              JSON.stringify({
                'boxel:operations': [
                  {
                    op: 'invoke',
                    'boxel:name': 'update',
                    href: POLICY_CARD_URL,
                    data: changed.data,
                  },
                ],
              }),
            ),
        ],
        [
          'an /_operations delete',
          () =>
            authed(
              request()
                .post('/_operations')
                .set('Accept', SupportedMimeType.BoxelOperations)
                .set('Content-Type', SupportedMimeType.BoxelOperations),
            ).send(
              JSON.stringify({
                'boxel:operations': [
                  {
                    op: 'invoke',
                    'boxel:name': 'delete',
                    href: POLICY_CARD_URL,
                  },
                ],
              }),
            ),
        ],
        [
          'a card PATCH',
          () =>
            authed(
              request()
                .patch('/policy')
                .set('Accept', SupportedMimeType.CardJson),
            ).send(JSON.stringify(changed)),
        ],
        [
          'a card DELETE',
          () =>
            authed(
              request()
                .delete('/policy')
                .set('Accept', SupportedMimeType.CardJson),
            ),
        ],
        [
          'a source DELETE',
          () =>
            authed(
              request()
                .delete('/policy.json')
                .set('Accept', SupportedMimeType.CardSource),
            ),
        ],
      ];
      // Each attempt starts from the stored card, so each route is judged on
      // its own rather than on what an earlier one left behind.
      for (let [label, attempt] of attempts) {
        await started!.realm.write('policy.json', policyCard);
        let response = await attempt();
        assert.strictEqual(response.status, 403, `${label}: ${response.text}`);
        assert.strictEqual(
          await started!.realm.operationCore.readFileAsText('policy.json'),
          policyCard,
          `${label}: the policy card is untouched`,
        );
      }
    });

    test('an admitted token can’t assume another user', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let response = await readCard(token).set('X-Boxel-Assume-User', READER);
      assertInvalidToken(assert, response, 'X-Boxel-Assume-User');
    });

    test('a route the realm dispatches on its path alone refuses it as an unknown token', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let response = await request()
        .get('/_capture/person-1')
        .set('Accept', '*/*')
        .set('Authorization', `Bearer ${token}`);
      assertInvalidToken(assert, response, '_capture/');
    });
  });

  module('how a Boxel API token is checked', function () {
    test('a token in the query string is refused without a lookup, and isn’t logged', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let telemetry = await telemetryDuring(
        async () => {
          let realm = await request()
            .get(`/person-1?access_token=${token}`)
            .set('Accept', SupportedMimeType.CardJson);
          assert.strictEqual(realm.status, 400, realm.text);
          let server = await request()
            .get(`/_archived-realms?access_token=${token}`)
            .set('Accept', SupportedMimeType.JSONAPI)
            .set('Authorization', `Bearer ${token}`);
          assert.strictEqual(server.status, 400, server.text);
        },
        { channels: ['realm'] },
      );
      assert.true(
        telemetry.logs.includes('not in the header'),
        'the refusal is logged',
      );
      assertNoSecrets(assert, telemetry, { 'access token': token });
    });

    test('a token in a form-encoded body is refused without a lookup, and isn’t logged', async function (assert) {
      let { token } = await oauthToken(OWNER);
      let telemetry = await telemetryDuring(
        async () => {
          let realm = await request()
            .post('/notes.md')
            .set('Accept', SupportedMimeType.CardSource)
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send(`access_token=${token}`);
          assert.strictEqual(realm.status, 400, realm.text);
          let server = await request()
            .post('/_create-realm')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send(`access_token=${token}`);
          assert.strictEqual(server.status, 400, server.text);
        },
        { channels: ['realm'] },
      );
      assertNoSecrets(assert, telemetry, { 'access token': token });
    });

    test('an /mcp token is refused on every realm and realm-server route', async function (assert) {
      let { token } = await oauthToken(OWNER, { resource: OAUTH_TEST_MCP });
      assertInvalidToken(assert, await readCard(token), 'realm');
      assertInvalidToken(assert, await archivedRealms(token), 'realm server');
      assertInvalidToken(assert, await federatedInfo(token), 'federated');
    });

    test('a token that isn’t one is refused as an unknown token', async function (assert) {
      assertInvalidToken(assert, await readCard('not-a-token'), 'realm');
      assertInvalidToken(
        assert,
        await archivedRealms('not-a-token'),
        'realm server',
      );
    });

    test('disconnecting the app applies on its next request', async function (assert) {
      let { token, grantId } = await oauthToken(OWNER);
      assert.strictEqual((await readCard(token)).status, 200);
      await endGrant(dbAdapter, grantId, 'user');
      assertInvalidToken(assert, await readCard(token), 'realm');
      assertInvalidToken(assert, await archivedRealms(token), 'realm server');
    });

    test('revoking the user’s sessions alone leaves it, and revoking their grants ends it', async function (assert) {
      let { token } = await oauthToken(OWNER);
      // The later revocation after a password change moves only the session
      // cutoff, which never ends an OAuth grant (ADR 021 §1.9).
      await revokeUserSessions(dbAdapter, OWNER);
      assert.strictEqual((await readCard(token)).status, 200);
      assert.strictEqual((await archivedRealms(token)).status, 200);
      await revokeUserOAuthGrants(dbAdapter, OWNER);
      assertInvalidToken(assert, await readCard(token), 'realm');
    });
  });

  // A tab token (`runtime-common/oauth-tab-token.ts`): what the prerender tab
  // of a command or capture an OAuth app starts holds in place of the user's
  // sessions. Code the app chose runs in that tab, so these pin that a tab
  // token reaches no more than the OAuth token behind it (ADR 021 §1.5). The
  // host sends a realm its session bare, so these do too.
  module('a tab token', function () {
    function readCardWith(token: string) {
      return request()
        .get('/person-1.json')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', token);
    }

    function writeSourceWith(token: string) {
      return request()
        .post('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Content-Type', SupportedMimeType.CardSource)
        .set('Authorization', token)
        .send('# Changed by a tab');
    }

    function federatedInfoWith(token: string) {
      return request()
        .post('/_federated-info')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', token)
        .send({ realms: [REALM_URL] });
    }

    test('reads a realm as its grant’s user, with that user’s permissions', async function (assert) {
      let { token } = await tabToken(READER, { scope: 'boxel:read' });
      let response = await readCardWith(token);
      assert.strictEqual(response.status, 200, response.text);

      let stranger = await tabToken(STRANGER, { scope: 'boxel:read' });
      let refused = await readCardWith(stranger.token);
      assert.strictEqual(refused.status, 403, refused.text);
    });

    test('passes the federated endpoints’ check as its grant’s user', async function (assert) {
      let { token } = await tabToken(READER, { scope: 'boxel:read' });
      let response = await federatedInfoWith(token);
      assert.strictEqual(response.status, 200, response.text);
    });

    test('a command’s writes as far as the grant’s scopes allow', async function (assert) {
      let { token } = await tabToken(OWNER);
      let written = await writeSourceWith(token);
      assert.true(succeeded(written), `${written.status} ${written.text}`);

      let read = await tabToken(OWNER, { scope: 'boxel:read' });
      let refused = await writeSourceWith(read.token);
      assert.strictEqual(
        refused.status,
        403,
        `a boxel:read grant can't write: ${refused.text}`,
      );
      assert.true(
        /error="insufficient_scope", .*scope="boxel:read boxel:write"/.test(
          refused.headers['www-authenticate'] ?? '',
        ),
        `refused at the scopes' ceiling, naming the grant's scope and the one to add: ${refused.headers['www-authenticate']}`,
      );
    });

    test('a capture’s never writes, whatever its grant allows', async function (assert) {
      let { token } = await tabToken(OWNER, { purpose: 'capture' });
      assert.strictEqual((await readCardWith(token)).status, 200);
      let refused = await writeSourceWith(token);
      assert.strictEqual(refused.status, 403, refused.text);
      let challenge = refused.headers['www-authenticate'] ?? '';
      assert.true(
        /error="insufficient_scope"/.test(challenge),
        `refused by the capture's purpose: ${challenge}`,
      );
      assert.false(
        /scope=/.test(challenge),
        `no sign-in can change what a capture may do, so the challenge names no scope: ${challenge}`,
      );
      let unwritten = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', token);
      assert.notStrictEqual(unwritten.text, '# Changed by a tab');
    });

    test('from an /mcp grant’s capture reads a realm and the federated reads as its grant’s user', async function (assert) {
      let { token } = await tabToken(READER, {
        resource: OAUTH_TEST_MCP,
        scope: 'boxel:read',
        purpose: 'capture',
      });
      let read = await readCardWith(token);
      assert.strictEqual(read.status, 200, read.text);
      let federated = await federatedInfoWith(token);
      assert.strictEqual(federated.status, 200, federated.text);

      let stranger = await tabToken(STRANGER, {
        resource: OAUTH_TEST_MCP,
        scope: 'boxel:read',
        purpose: 'capture',
      });
      let refused = await readCardWith(stranger.token);
      assert.strictEqual(refused.status, 403, refused.text);
    });

    test('from an /mcp grant’s capture never writes, whatever its grant allows', async function (assert) {
      let { token } = await tabToken(OWNER, {
        resource: OAUTH_TEST_MCP,
        purpose: 'capture',
      });
      assert.strictEqual((await readCardWith(token)).status, 200);
      let refused = await writeSourceWith(token);
      assert.true(refusedAsClientError(refused), refused.text);
      let unwritten = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', token);
      assert.notStrictEqual(unwritten.text, '# Changed by a tab');
    });

    test('a module check’s never writes, whatever its grant allows', async function (assert) {
      let { token } = await tabToken(OWNER, { purpose: 'module-check' });
      assert.strictEqual((await readCardWith(token)).status, 200);
      let refused = await writeSourceWith(token);
      assert.strictEqual(refused.status, 403, refused.text);
      let challenge = refused.headers['www-authenticate'] ?? '';
      assert.true(
        /error="insufficient_scope"/.test(challenge),
        `refused by the module check's purpose: ${challenge}`,
      );
      assert.false(
        /scope=/.test(challenge),
        `no sign-in can change what a module check may do, so the challenge names no scope: ${challenge}`,
      );
      let unwritten = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', token);
      assert.notStrictEqual(unwritten.text, '# Changed by a tab');
    });

    test('from an /mcp grant’s module check reads as its grant’s user, never writes, and is refused on its next use once the app is disconnected', async function (assert) {
      let { token, grantId } = await tabToken(OWNER, {
        resource: OAUTH_TEST_MCP,
        scope: 'boxel:read',
        purpose: 'module-check',
      });
      assert.strictEqual((await readCardWith(token)).status, 200);
      assert.strictEqual((await federatedInfoWith(token)).status, 200);
      let refused = await writeSourceWith(token);
      assert.true(refusedAsClientError(refused), refused.text);
      await endGrant(dbAdapter, grantId, 'user');
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    test('from an /mcp grant’s command meets /mcp’s route map, which maps no write', async function (assert) {
      let { token } = await tabToken(OWNER, { resource: OAUTH_TEST_MCP });
      assert.strictEqual((await readCardWith(token)).status, 200);
      let refused = await writeSourceWith(token);
      assert.strictEqual(refused.status, 401, refused.text);
      let unwritten = await request()
        .get('/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', token);
      assert.notStrictEqual(unwritten.text, '# Changed by a tab');
    });

    test('from an /mcp grant is refused on its next use once the app is disconnected', async function (assert) {
      let { token, grantId } = await tabToken(OWNER, {
        resource: OAUTH_TEST_MCP,
        purpose: 'capture',
      });
      assert.strictEqual((await readCardWith(token)).status, 200);
      assert.strictEqual((await federatedInfoWith(token)).status, 200);
      await endGrant(dbAdapter, grantId, 'user');
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    test('is refused when it names a resource its grant doesn’t hold', async function (assert) {
      let namesMCP = await tabToken(OWNER, {
        resource: BOXEL_API,
        claimResource: OAUTH_TEST_MCP,
        purpose: 'capture',
      });
      assertNoCredential(assert, await readCardWith(namesMCP.token), 'realm');
      assertInvalidToken(
        assert,
        await federatedInfoWith(namesMCP.token),
        'federated',
      );

      let namesBoxelApi = await tabToken(OWNER, {
        resource: OAUTH_TEST_MCP,
        claimResource: BOXEL_API,
        purpose: 'capture',
      });
      assertNoCredential(
        assert,
        await readCardWith(namesBoxelApi.token),
        'realm, naming the Boxel API',
      );
      assertInvalidToken(
        assert,
        await federatedInfoWith(namesBoxelApi.token),
        'federated, naming the Boxel API',
      );

      let namesNone = await tabToken(OWNER, {
        resource: OAUTH_TEST_MCP,
        claimResource: undefined,
        purpose: 'capture',
      });
      assertNoCredential(
        assert,
        await readCardWith(namesNone.token),
        'realm, naming no resource',
      );
    });

    test('is refused when it names a resource no tab token may name', async function (assert) {
      let { token } = await tabToken(OWNER, {
        claimResource: `${OAUTH_TEST_ISSUER}/elsewhere`,
      });
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    test('naming no resource is the Boxel API’s', async function (assert) {
      let { token } = await tabToken(OWNER, { claimResource: undefined });
      let read = await readCardWith(token);
      assert.strictEqual(read.status, 200, read.text);
      let federated = await federatedInfoWith(token);
      assert.strictEqual(federated.status, 200, federated.text);
    });

    test('is refused everywhere the Boxel API maps nothing, and on every route that checks a session itself', async function (assert) {
      let { token } = await tabToken(OWNER);
      let realmRoutes: ['get' | 'post', string][] = [
        ['get', '/_permissions'],
        ['post', '/_session'],
      ];
      for (let [method, path] of realmRoutes) {
        let response = await request()
          [method](path)
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Authorization', token);
        let refused = refusedAsClientError(response) && response.status !== 404;
        assert.true(
          refused,
          `${method.toUpperCase()} ${path}: ${response.status} ${response.text}`,
        );
      }
      // A realm-server route behind a session check refuses it on its
      // signature, mapped or not: a tab reaches the realm server only through
      // the federated reads and the routes that spend AI credits, which
      // "spending AI credits" covers.
      let serverRoutes: ['get' | 'post', string][] = [
        ['post', '/_realm-auth'],
        ['post', '/_server-session'],
        ['get', '/_user'],
        ['get', '/_archived-realms'],
        ['post', '/_run-command'],
        ['post', '/_capture'],
        ['get', '/_user-keys'],
      ];
      for (let [method, path] of serverRoutes) {
        let response = await request()
          [method](path)
          .set('Accept', 'application/json')
          .set('Authorization', token);
        let refused = refusedAsClientError(response) && response.status !== 404;
        assert.true(
          refused,
          `${method.toUpperCase()} ${path}: ${response.status} ${response.text}`,
        );
      }
    });

    test('disconnecting the app ends it on its next request', async function (assert) {
      let { token, grantId } = await tabToken(OWNER);
      assert.strictEqual((await readCardWith(token)).status, 200);
      assert.strictEqual((await federatedInfoWith(token)).status, 200);
      await endGrant(dbAdapter, grantId, 'user');
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    test('revoking the user’s sessions alone leaves it, and revoking their grants ends it', async function (assert) {
      let { token } = await tabToken(OWNER);
      // As for the access token it stands in for (ADR 021 §1.9).
      await revokeUserSessions(dbAdapter, OWNER);
      assert.strictEqual((await readCardWith(token)).status, 200);
      await revokeUserOAuthGrants(dbAdapter, OWNER);
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    // A realm judges a tab token it can't admit as a session that doesn't
    // verify: no credential, so a realm only its users may read refuses it.
    function assertNoCredential(
      assert: Assert,
      response: supertest.Response,
      label: string,
    ) {
      assert.strictEqual(response.status, 401, `${label}: ${response.text}`);
    }

    test('is refused once it expires', async function (assert) {
      let { token } = await tabToken(OWNER, { lifetimeSeconds: -60 });
      assertNoCredential(assert, await readCardWith(token), 'realm');
      assertInvalidToken(assert, await federatedInfoWith(token), 'federated');
    });

    test('is no credential in a realm it wasn’t minted for', async function (assert) {
      let { token } = await tabToken(OWNER, {
        realm: 'http://127.0.0.1:0/another-realm/',
      });
      assertNoCredential(assert, await readCardWith(token), 'realm');
    });

    // The keys never cross: a tab token never verifies as a session (the
    // tests above present real ones to session checks), and whatever the
    // tab-token key signs is never a session either.
    test('what the tab-token key signs is no session', async function (assert) {
      let sessionShaped = jwt.sign(
        {
          user: OWNER,
          realm: REALM_URL,
          permissions: ['read', 'write', 'realm-owner'],
          sessionRoom: '',
          realmServerURL: REALM_URL,
        },
        oauthTabTokenSecret(realmSecretSeed),
        { expiresIn: '1h' },
      );
      assertNoCredential(assert, await readCardWith(sessionShaped), 'realm');
      assertNoCredential(
        assert,
        await federatedInfoWith(sessionShaped),
        'federated',
      );
      assertNoCredential(
        assert,
        await request()
          .get('/_archived-realms')
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Authorization', `Bearer ${sessionShaped}`),
        'realm server',
      );
    });
  });

  // `/_request-forward` and the OpenRouter passthrough spend the user's AI
  // credits, so only a grant holding `boxel:spend-credit` reaches them, and
  // a command's tab token on such a grant. The AI provider is stubbed; each
  // call it answers costs 0.003 USD, 3 credits.
  module('spending AI credits', function (hooks) {
    const SPEND = 'boxel:read boxel:write boxel:spend-credit';
    const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
    let providerCalls: string[];

    setupSecretsKeyring(hooks);

    hooks.beforeEach(async function () {
      await insertProxyEndpoints(dbAdapter, [
        {
          url: CHAT_URL,
          apiKey: 'sk-or-v1-test-oauth-spend',
          creditStrategy: 'openrouter',
          supportsStreaming: true,
        },
      ]);
      AllowedProxyDestinations.reset();
      await addToCreditsLedger(dbAdapter, {
        userId: userIds[OWNER],
        creditAmount: 50,
        creditType: 'extra_credit',
        subscriptionCycleId: null,
      });
      providerCalls = [];
      let realFetch = global.fetch.bind(globalThis);
      sinon
        .stub(global, 'fetch')
        .callsFake(
          async (input: string | URL | Request, init?: RequestInit) => {
            let url =
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (url.startsWith(CHAT_URL)) {
              providerCalls.push(url);
              return new Response(
                JSON.stringify({
                  id: `gen-oauth-${providerCalls.length}`,
                  choices: [{ message: { content: 'Hi' } }],
                  usage: { total_tokens: 10, cost: 0.003 },
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            return realFetch(input, init);
          },
        );
    });

    hooks.afterEach(function () {
      sinon.restore();
      AllowedProxyDestinations.reset();
    });

    const CHAT_BODY = {
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
    };

    function forward(authorization: string) {
      return request()
        .post('/_request-forward')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', authorization)
        .send({
          url: CHAT_URL,
          method: 'POST',
          requestBody: JSON.stringify(CHAT_BODY),
        });
    }

    function passthrough(authorization: string) {
      return request()
        .post('/_openrouter/chat/completions')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', authorization)
        .send(CHAT_BODY);
    }

    async function ownerCharges(): Promise<number[]> {
      return (await getLedgerEntries(dbAdapter, { userId: userIds[OWNER] }))
        .filter((entry) => entry.creditAmount < 0)
        .map(({ creditAmount }) => creditAmount);
    }

    function assertNeedsSpendScope(
      assert: Assert,
      response: supertest.Response,
      label: string,
    ) {
      assert.strictEqual(response.status, 403, `${label}: ${response.text}`);
      let challenge = response.headers['www-authenticate'] ?? '';
      assert.true(
        /error="insufficient_scope"/.test(challenge),
        `${label}: the challenge says insufficient_scope`,
      );
      assert.true(
        /scope="boxel:read boxel:write boxel:spend-credit"/.test(challenge),
        `${label}: the challenge names the grant's scopes plus boxel:spend-credit`,
      );
      assert.deepEqual(
        response.body,
        {
          error: 'insufficient_scope',
          scope: 'boxel:read boxel:write boxel:spend-credit',
        },
        `${label}: the body names them too`,
      );
    }

    test('a token without boxel:spend-credit is refused on both routes, naming the scope', async function (assert) {
      let { token } = await oauthToken(OWNER);
      assertNeedsSpendScope(
        assert,
        await forward(`Bearer ${token}`),
        'forward',
      );
      assertNeedsSpendScope(
        assert,
        await passthrough(`Bearer ${token}`),
        'passthrough',
      );
      assert.deepEqual(providerCalls, [], 'the AI provider is never called');
      assert.deepEqual(await ownerCharges(), [], 'nothing is charged');
    });

    test('a boxel:spend-credit token forwards a call on both routes and charges its user', async function (assert) {
      let { token } = await oauthToken(OWNER, { scope: SPEND });
      let forwarded = await forward(`Bearer ${token}`);
      assert.strictEqual(forwarded.status, 200, forwarded.text);
      let passed = await passthrough(`Bearer ${token}`);
      assert.strictEqual(passed.status, 200, passed.text);
      assert.strictEqual(providerCalls.length, 2, 'the provider answered both');
      await waitUntil(async () => (await ownerCharges()).length === 2, {
        timeoutMessage: 'both calls are charged to the grant’s user',
      });
      assert.deepEqual(await ownerCharges(), [-3, -3]);
    });

    test('a session still forwards a call', async function (assert) {
      let session = createRealmServerJWT(
        { user: OWNER, sessionRoom: 'a-room' },
        realmSecretSeed,
      );
      let forwarded = await forward(`Bearer ${session}`);
      assert.strictEqual(forwarded.status, 200, forwarded.text);
    });

    test('a token holding only boxel:spend-credit reaches nothing else', async function (assert) {
      let { token } = await oauthToken(OWNER, { scope: 'boxel:spend-credit' });
      assert.strictEqual(
        (await forward(`Bearer ${token}`)).status,
        200,
        'it forwards',
      );
      let read = await readCard(token);
      assert.strictEqual(read.status, 403, `a realm read: ${read.text}`);
      let archived = await archivedRealms(token);
      assert.strictEqual(
        archived.status,
        403,
        `a realm-server read: ${archived.text}`,
      );
      let written = await patchCard(token);
      assert.strictEqual(written.status, 403, `a realm write: ${written.text}`);
    });

    test('disconnecting the app refuses its next spending call', async function (assert) {
      let { token, grantId } = await oauthToken(OWNER, { scope: SPEND });
      assert.strictEqual((await forward(`Bearer ${token}`)).status, 200);
      await endGrant(dbAdapter, grantId, 'user');
      assertInvalidToken(assert, await forward(`Bearer ${token}`), 'forward');
      assertInvalidToken(
        assert,
        await passthrough(`Bearer ${token}`),
        'passthrough',
      );
      assert.strictEqual(providerCalls.length, 1);
    });

    test('a command’s tab token spends when its grant holds boxel:spend-credit', async function (assert) {
      let { token } = await tabToken(OWNER, { scope: SPEND });
      let forwarded = await forward(token);
      assert.strictEqual(forwarded.status, 200, forwarded.text);
      let passed = await passthrough(`Bearer ${token}`);
      assert.strictEqual(passed.status, 200, passed.text);
      await waitUntil(async () => (await ownerCharges()).length === 2, {
        timeoutMessage: 'both calls are charged to the grant’s user',
      });
    });

    test('a command’s tab token is refused, naming the scope, when its grant lacks it', async function (assert) {
      let { token } = await tabToken(OWNER);
      assertNeedsSpendScope(assert, await forward(token), 'forward');
      assertNeedsSpendScope(
        assert,
        await passthrough(`Bearer ${token}`),
        'passthrough',
      );
      assert.deepEqual(providerCalls, []);
    });

    test('a capture’s or module check’s tab token never spends, whatever its grant holds', async function (assert) {
      for (let purpose of ['capture', 'module-check'] as const) {
        let { token } = await tabToken(OWNER, { scope: SPEND, purpose });
        assertInvalidToken(assert, await forward(token), `${purpose} forward`);
        assertInvalidToken(
          assert,
          await passthrough(`Bearer ${token}`),
          `${purpose} passthrough`,
        );
      }
      assert.deepEqual(providerCalls, []);
    });

    test('an /mcp grant’s tab token never spends', async function (assert) {
      let { token } = await tabToken(OWNER, { resource: OAUTH_TEST_MCP });
      assertInvalidToken(assert, await forward(token), 'forward');
      assertInvalidToken(
        assert,
        await passthrough(`Bearer ${token}`),
        'passthrough',
      );
      assert.deepEqual(providerCalls, []);
    });

    test('a tab token is refused once its grant ends', async function (assert) {
      let { token, grantId } = await tabToken(OWNER, { scope: SPEND });
      await endGrant(dbAdapter, grantId, 'user');
      assertInvalidToken(assert, await forward(token), 'forward');
      assert.deepEqual(providerCalls, []);
    });

    test('a spending tab token still reaches no other realm-server route behind a session check', async function (assert) {
      let { token } = await tabToken(OWNER, { scope: SPEND });
      for (let [method, path] of [
        ['get', '/_user'],
        ['get', '/_archived-realms'],
        ['post', '/_run-command'],
      ] as ['get' | 'post', string][]) {
        let response = await request()
          [method](path)
          .set('Accept', 'application/json')
          .set('Authorization', token);
        assert.strictEqual(
          response.status,
          401,
          `${method.toUpperCase()} ${path}: ${response.text}`,
        );
      }
    });
  });

  module('signing in as the grant’s user', function (hooks) {
    const SIGN_IN = 'boxel:read boxel:write boxel:sign-in-as-you';
    let matrixUser: string;

    hooks.beforeEach(async function () {
      await ensureMatrixAdminUser();
      let username = `oauth-sign-in-${randomBytes(6).toString('hex')}`;
      ({ userId: matrixUser } = await registerUser({
        matrixURL,
        displayname: username,
        username,
        password: `pw-${randomBytes(12).toString('hex')}`,
        registrationSecret: matrixRegistrationSecret,
      }));
      let [{ id }] = (await dbAdapter.execute(
        `INSERT INTO users (matrix_user_id) VALUES ($1) RETURNING id`,
        { bind: [matrixUser] },
      )) as { id: string }[];
      userIds[matrixUser] = id;
    });

    function signInToken(authorization: string, purpose: unknown) {
      return request()
        .post('/_oauth-sign-in-token')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set('Authorization', authorization)
        .send({
          data: {
            type: 'oauth-sign-in-token',
            attributes: { for: purpose },
          },
        });
    }

    test('a token without boxel:sign-in-as-you is refused, naming the scope', async function (assert) {
      let { token } = await oauthToken(matrixUser);
      let response = await signInToken(`Bearer ${token}`, 'browser');
      assert.strictEqual(response.status, 403, response.text);
      assert.true(
        /scope="boxel:read boxel:write boxel:sign-in-as-you"/.test(
          response.headers['www-authenticate'] ?? '',
        ),
        'the challenge names the grant’s scopes plus boxel:sign-in-as-you',
      );
      assert.deepEqual(response.body, {
        error: 'insufficient_scope',
        scope: 'boxel:read boxel:write boxel:sign-in-as-you',
      });
    });

    test('for a browser, it answers a single-use Matrix login token for the grant’s user', async function (assert) {
      let { token } = await oauthToken(matrixUser, { scope: SIGN_IN });
      let response = await signInToken(`Bearer ${token}`, 'browser');
      assert.strictEqual(response.status, 201, response.text);
      assert.strictEqual(response.body.data.type, 'login-token');
      let { loginToken, expiresInMs } = response.body.data.attributes;
      assert.strictEqual(typeof loginToken, 'string');
      assert.true(expiresInMs > 0, 'it says when it expires');

      let redeem = () =>
        fetch(new URL('_matrix/client/v3/login', matrixURL), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'm.login.token', token: loginToken }),
        });
      let redeemed = await redeem();
      assert.strictEqual(redeemed.status, 200, 'the token signs in');
      let body = (await redeemed.json()) as Record<string, any>;
      assert.strictEqual(body.user_id, matrixUser, 'as the grant’s user');
      await logoutMatrixAccessToken({
        matrixURL,
        accessToken: body.access_token,
      });
      assert.strictEqual((await redeem()).status, 403, 'and only once');
    });

    test('a second login token within the minute says when to try again', async function (assert) {
      let { token } = await oauthToken(matrixUser, { scope: SIGN_IN });
      let first = await signInToken(`Bearer ${token}`, 'browser');
      assert.strictEqual(first.status, 201, first.text);
      let second = await signInToken(`Bearer ${token}`, 'browser');
      assert.strictEqual(second.status, 429, second.text);
      assert.strictEqual(second.body.errors[0].code, 'rate-limited');
      let { retryAfterMs } = second.body.errors[0].meta;
      assert.true(retryAfterMs > 0, 'a wait is named');
      assert.true(retryAfterMs <= 60_000, 'within a minute');
    });

    test('for a session, it answers a realm-server session of at most a day, and no Matrix token', async function (assert) {
      let { token } = await oauthToken(matrixUser, { scope: SIGN_IN });
      let response = await signInToken(`Bearer ${token}`, 'session');
      assert.strictEqual(response.status, 201, response.text);
      assert.strictEqual(response.body.data.type, 'realm-server-session');
      let attributes = response.body.data.attributes;
      assert.deepEqual(
        Object.keys(attributes).sort(),
        ['expiresAt', 'token'],
        'only the session and when it ends',
      );
      let claims = jwt.verify(attributes.token, realmSecretSeed) as {
        user: string;
        sessionRoom: string;
        iat: number;
        exp: number;
      };
      assert.strictEqual(claims.user, matrixUser, 'for the grant’s user');
      assert.strictEqual(
        claims.sessionRoom,
        await fetchSessionRoom(dbAdapter, matrixUser),
        'naming the user’s session room, made if they had none',
      );
      assert.true(
        claims.exp - claims.iat <= 24 * 60 * 60,
        'it lasts no more than a day',
      );
      assert.strictEqual(
        new Date(attributes.expiresAt).getTime(),
        claims.exp * 1000,
        'and says when it ends',
      );
      let list = await request()
        .get('/_user-realms')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${attributes.token}`);
      assert.strictEqual(list.status, 200, `the session works: ${list.text}`);
    });

    test('it answers neither a session nor a tab token', async function (assert) {
      let session = createRealmServerJWT(
        { user: matrixUser, sessionRoom: 'a-room' },
        realmSecretSeed,
      );
      let bySession = await signInToken(`Bearer ${session}`, 'session');
      assert.strictEqual(bySession.status, 403, bySession.text);
      assert.strictEqual(bySession.body.errors[0].code, 'oauth-only');

      let { token: tab } = await tabToken(matrixUser, { scope: SIGN_IN });
      let byTab = await signInToken(`Bearer ${tab}`, 'session');
      assert.strictEqual(byTab.status, 401, `a tab token: ${byTab.text}`);
    });

    test('it refuses a purpose it doesn’t know', async function (assert) {
      let { token } = await oauthToken(matrixUser, { scope: SIGN_IN });
      let response = await signInToken(`Bearer ${token}`, 'everything');
      assert.strictEqual(response.status, 400, response.text);
    });

    test('a token holding only boxel:sign-in-as-you reaches nothing else', async function (assert) {
      let { token } = await oauthToken(matrixUser, {
        scope: 'boxel:sign-in-as-you',
      });
      let read = await readCard(token);
      assert.strictEqual(read.status, 403, `a realm read: ${read.text}`);
      let list = await request()
        .get('/_user-realms')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(list.status, 403, `a server read: ${list.text}`);
    });

    test('ending the grant refuses its next sign-in', async function (assert) {
      let { token, grantId } = await oauthToken(matrixUser, {
        scope: SIGN_IN,
      });
      await endGrant(dbAdapter, grantId, 'user');
      let response = await signInToken(`Bearer ${token}`, 'session');
      assert.strictEqual(response.status, 401, response.text);
    });

    test('its answers never reach the request log', async function (assert) {
      let { token } = await oauthToken(matrixUser, { scope: SIGN_IN });
      let minted: string[] = [];
      let telemetry = await telemetryDuring(async () => {
        let session = await signInToken(`Bearer ${token}`, 'session');
        minted.push(session.body.data.attributes.token);
        let browser = await signInToken(`Bearer ${token}`, 'browser');
        minted.push(browser.body.data.attributes.loginToken);
      });
      assertNoSecrets(assert, telemetry, {
        'the OAuth token': token,
        'the realm-server session': minted[0],
        'the Matrix login token': minted[1],
      });
    });
  });

  module('the Boxel API’s route map', function () {
    test('names only routes the routers register, and none it must never map', async function (assert) {
      let resource = boxelApiResource(
        buildRegistry(OAUTH_TEST_ISSUER),
        OAUTH_TEST_ISSUER,
      );
      let serverRoutes = new Set<string>();
      for (let middleware of started!.app.middleware) {
        let router = (middleware as { router?: { stack: unknown[] } }).router;
        for (let layer of (router?.stack ?? []) as {
          path: string;
          methods: string[];
        }[]) {
          for (let method of layer.methods) {
            serverRoutes.add(`${method} ${layer.path}`);
          }
        }
      }
      let realmRoutes = new Set(
        started!.realm
          .routeDescriptions()
          .map(({ method, mimeType, path }) => `${method} ${mimeType} ${path}`),
      );
      let forbidden = [
        /^\/_session$/,
        /^\/_permissions$/,
        /^\/_sign-capture-urls$/,
        /^\/_server-session$/,
        /^\/_realm-auth$/,
        /^\/_editable-published-realms$/,
        /^\/_delegate-session$/,
        /^\/_diagnostic-render-token$/,
        /^\/_(user-keys|key-|user-key-grants|system-keys|data-keys|platform-)/,
        /^\/_secure-/,
        /^\/_oauth(\/|-provider|$)/,
        /^\/mcp$/,
      ];
      for (let scope of resource.scopes) {
        assert.strictEqual(
          scope.routes.some(
            (route) =>
              route.on === 'server' && route.path === '/_oauth-sign-in-token',
          ),
          scope.name === 'boxel:sign-in-as-you',
          `${scope.name}: only boxel:sign-in-as-you maps the sign-in route`,
        );
        for (let route of scope.routes) {
          let named =
            route.on === 'server'
              ? `${route.method} ${route.path}`
              : `${route.method} ${route.mimeType} ${route.path}`;
          assert.true(
            route.on === 'server'
              ? serverRoutes.has(named)
              : realmRoutes.has(named),
            `${scope.name}: ${route.on} route ${named} is registered`,
          );
          assert.false(
            forbidden.some((pattern) => pattern.test(route.path)),
            `${scope.name}: ${named} is not one a scope may map`,
          );
        }
      }
    });
  });

  module('`/mcp`’s route map', function () {
    test('maps only `/mcp` and what a tab reads, all of it registered', async function (assert) {
      let registry = buildRegistry(OAUTH_TEST_ISSUER);
      let mcp = registry.find(({ id }) => id === OAUTH_TEST_MCP);
      let boxelApiRead = boxelApiResource(
        registry,
        OAUTH_TEST_ISSUER,
      ).scopes.find(({ name }) => name === 'boxel:read');
      let named = (route: OAuthRoute) =>
        route.on === 'server'
          ? `${route.method} ${route.path}`
          : `${route.method} ${route.mimeType} ${route.path}`;
      let reads = new Set(boxelApiRead!.routes.map(named));
      let realmRoutes = new Set(
        started!.realm
          .routeDescriptions()
          .map(({ method, mimeType, path }) => `${method} ${mimeType} ${path}`),
      );
      assert.ok(mcp, 'the registry declares /mcp');
      for (let scope of mcp!.scopes) {
        assert.true(
          scope.routes.some(
            (route) =>
              route.on === 'server' &&
              route.method === 'POST' &&
              route.path === '/mcp',
          ),
          `${scope.name}: maps POST /mcp`,
        );
        for (let route of scope.routes) {
          if (route.on === 'server' && route.path === '/mcp') {
            continue;
          }
          assert.true(
            reads.has(named(route)),
            `${scope.name}: ${named(route)} is one the Boxel API's boxel:read maps`,
          );
          if (route.on === 'realm') {
            assert.true(
              realmRoutes.has(named(route)),
              `${scope.name}: realm route ${named(route)} is registered`,
            );
          }
        }
      }
    });
  });

  // What an Automation card's view, its editor and the realm config read. A
  // card a tab renders reads them too, so a tab token reaches them as well.
  module('the automation views', function () {
    const AUTOMATION = `${REALM_URL}automation-1`;
    const STATUS = `/_automation-status?automation=${encodeURIComponent(AUTOMATION)}`;
    const RUNS = `/_automation-runs?automation=${encodeURIComponent(AUTOMATION)}&limit=5`;
    const VIEWS = [
      STATUS,
      RUNS,
      '/_automations',
      '/_automations-reading',
      '/_automation-webhooks',
    ];

    function viewWith(path: string, authorization: string) {
      return request()
        .get(path)
        .set('Accept', SupportedMimeType.JSON)
        .set('Authorization', authorization);
    }

    test('a boxel:read token lists a direct writer the automation’s runs and reads each run’s card, and nothing is refused', async function (assert) {
      let run = await createAutomationRun(dbAdapter, {
        automationId: rri(AUTOMATION),
        realm: ri(REALM_URL),
        trigger: 'nightly',
        slot: 'slot-1',
        actsAs: OWNER,
      });
      let { token } = await oauthToken(OWNER, { scope: 'boxel:read' });
      let response: supertest.Response | undefined;
      let runCard: supertest.Response | undefined;
      let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
        response = await viewWith(RUNS, `Bearer ${token}`);
        runCard = await request()
          .get(`/_automation-runs/${run.id}`)
          .set('Accept', SupportedMimeType.CardJson)
          .set('Authorization', `Bearer ${token}`);
      });
      assert.strictEqual(response!.status, 200, response!.text);
      assert.true(
        response!.body.meta.directWriter,
        'the owner is a direct writer',
      );
      assert.deepEqual(
        response!.body.data.map(({ id }: { id: string }) => id),
        [run.id],
        'the run is listed',
      );
      assert.strictEqual(runCard!.status, 200, runCard!.text);
      assert.strictEqual(
        runCard!.body.data.id,
        `${REALM_URL}_automation-runs/${run.id}`,
        'the run is read as its card',
      );
      assert.deepEqual(
        oauthEvents(lines).filter(({ event }) => event === 'resource-refused'),
        [],
        'no refusal is recorded',
      );
    });

    test('a capture’s tab token shows a direct writer the automation’s status, as the card it renders reads it', async function (assert) {
      let { token } = await tabToken(OWNER, {
        scope: 'boxel:read',
        purpose: 'capture',
      });
      let response = await viewWith(STATUS, token);
      assert.strictEqual(response.status, 200, response.text);
      assert.true(
        response.body.meta.directWriter,
        'the tab token’s user is a direct writer',
      );
    });

    test('a token or tab token of a user who isn’t a direct writer is told so on each view, never refused', async function (assert) {
      let credentials: [string, string][] = [
        [
          'a boxel:read token',
          `Bearer ${(await oauthToken(READER, { scope: 'boxel:read' })).token}`,
        ],
        [
          'a capture’s tab token',
          (
            await tabToken(READER, {
              scope: 'boxel:read',
              purpose: 'capture',
            })
          ).token,
        ],
        [
          'an /mcp grant’s capture tab token',
          (
            await tabToken(READER, {
              resource: OAUTH_TEST_MCP,
              scope: 'boxel:read',
              purpose: 'capture',
            })
          ).token,
        ],
      ];
      for (let [label, authorization] of credentials) {
        for (let path of VIEWS) {
          let response = await viewWith(path, authorization);
          assert.strictEqual(
            response.status,
            200,
            `${label} on ${path}: ${response.text}`,
          );
          assert.false(
            response.body.meta?.directWriter,
            `${label} on ${path}: told it isn’t a direct writer`,
          );
          let shown = response.body.data ?? [];
          assert.strictEqual(
            shown.length,
            0,
            `${label} on ${path}: shown nothing`,
          );
        }
      }
    });
  });
});
