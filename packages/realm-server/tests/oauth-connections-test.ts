import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { rri, SupportedMimeType } from '@cardstack/runtime-common';
import type { LooseSingleCardDocument, Realm } from '@cardstack/runtime-common';
import {
  createAutomationRunToken,
  createJWT,
  setupPermissionedRealmCached,
  automationFixture,
  TEST_AUTOMATION_PATH,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import {
  startStubOAuthProvider,
  type StubOAuthProvider,
} from './helpers/stub-oauth-provider.ts';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import {
  installSecretsKeyring,
  LocalKeyProvider,
  resetSecretsAtRest,
  type SecretsKeyring,
} from '../lib/secrets-at-rest/index.ts';
import {
  addUserKey,
  mintKeyWriteTicket,
  deleteUserKey,
  replaceUserKeyValue,
  type KeyWriteAction,
} from '../lib/user-keys.ts';
import { shareKey, suspendShare, swapKeyIntoShare } from '../lib/key-shares.ts';
import {
  addOAuthClient,
  addPlatformClient,
  configureOAuth,
  resetOAuth,
} from '../lib/oauth.ts';
import { automationAdmission } from '../lib/key-bindings.ts';
import {
  setKeyGrantSink,
  type KeyGrantEvent,
} from '../lib/key-grant-rejection.ts';
import { automationCredentialNotices } from '../lib/automation-credential-notices.ts';
import { configureCredentialRetryDelays } from '@cardstack/runtime-common/automation-run-limits';
import {
  getAutomationRun,
  type AutomationRun,
} from '@cardstack/runtime-common/automation-runs';

// ============================================================================
// OAuth clients and connections end to end, against a stub OAuth vendor that
// is the authorization server and the API both: a person connects through a
// client from the secure window, approves an operation for the connection,
// and an automation calls the API with an access token the realm server mints
// and refreshes.
//
// The vendor's URL is written into the card module before anything starts,
// so it listens on a fixed port. Its other loopback name is another host.
// ============================================================================

const realmURL = new URL('http://127.0.0.1:4444/oauth-connections-test/');
const secureOriginURL = new URL('https://secure.oauth.test/secure');
const PROVIDER_PORT = 4526;
const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const OTHER_HOST = `http://localhost:${PROVIDER_PORT}`;
const OPERATIONS = SupportedMimeType.BoxelOperations;
const OWNER = '@oauth-owner:localhost';
const TEAMMATE = '@oauth-teammate:localhost';
const REALM_USER = '@node-test_realm:localhost';
const CLIENT_ID = 'Iv1.stub-client';
const CLIENT_SECRET = 'stub-client-secret-6c1e0f';
const ROTATED_SECRET = 'stub-client-secret-rotated-9a2b';
const SERVICE = { module: rri(`${realmURL.href}service`), name: 'Service' };

const serviceModule = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";

  export class Service extends CardDef {
    @field title = contains(StringField);

    @operation static me = {
      base: 'callApi',
      url: '${PROVIDER}/api/user',
      headers: { authorization: 'Bearer {{userKey}}' },
    };

    @operation static elsewhere = {
      base: 'callApi',
      url: '${OTHER_HOST}/api/user',
      headers: { authorization: 'Bearer {{userKey}}' },
    };

    @operation static probe = {
      base: 'callApi',
      url: '${PROVIDER}/probe',
      headers: { authorization: 'Bearer {{userKey}}' },
    };

    @operation static team = {
      base: 'callApi',
      url: '${PROVIDER}/api/team',
      headers: { authorization: 'Bearer {{apiKey}}' },
    };
  }
`;

const service: LooseSingleCardDocument = {
  data: {
    type: 'card',
    attributes: { title: 'the service' },
    meta: { adoptsFrom: SERVICE },
  },
};

module(basename(import.meta.filename), function (hooks) {
  setupCatalogTestSubset(hooks);

  let realm: Realm;
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;
  let keyring: SecretsKeyring;
  let provider: StubOAuthProvider;
  let clock: number;

  hooks.before(async function () {
    provider = await startStubOAuthProvider({
      port: PROVIDER_PORT,
      clients: [],
    });
  });
  hooks.after(async function () {
    await provider.close();
  });

  hooks.beforeEach(async function () {
    keyring = installSecretsKeyring(
      await new LocalKeyProvider().loadDataKeys(),
    );
    configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    clock = Date.now();
    configureOAuth({ retryDelaysMs: [0, 0], now: () => clock });
    // A run's call asks a failing token endpoint once, unless a test says
    // otherwise.
    configureCredentialRetryDelays([]);
    Object.assign(provider, {
      clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }],
      tokenRequests: [],
      apiCalls: [],
      authorizeRequests: [],
      issued: [],
      expiresIn: 3600,
      issueRefreshTokens: true,
      rotate: true,
      fail: [],
      tokenDelayMs: 0,
      apiUnauthorized: 0,
      onApiUnauthorized: undefined,
      deny: false,
    });
  });
  hooks.afterEach(function () {
    configureCredentialRetryDelays();
    resetOAuth();
    resetOutbound();
    resetSecretsAtRest();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL,
    secureOriginURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [TEAMMATE]: ['read', 'write'],
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'service.gts': serviceModule,
      ...automationFixture({
        operations: [
          { type: SERVICE, names: ['me', 'elsewhere', 'probe', 'team'] },
        ],
      }),
      'the-service.json': service,
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter;
    },
  });

  async function ticket(
    owner: string,
    action: KeyWriteAction,
    {
      keyId = null,
      realm: realmOf = null,
    }: { keyId?: string | null; realm?: URL | null } = {},
  ) {
    return (
      await mintKeyWriteTicket(dbAdapter, owner, {
        action,
        keyId,
        realmURL: realmOf?.href ?? null,
        shareId: null,
      })
    ).ticket;
  }

  function clientSettings(overrides: Record<string, unknown> = {}) {
    return {
      clientId: CLIENT_ID,
      authorizeUrl: `${PROVIDER}/authorize`,
      tokenUrl: `${PROVIDER}/token`,
      scopes: 'read:user repo:status',
      apiHosts: [`${PROVIDER}/api/`],
      ...overrides,
    };
  }

  async function addClient(owner = OWNER, overrides = {}, name = 'stub app') {
    return await addOAuthClient(dbAdapter, keyring, {
      owner,
      name,
      value: CLIENT_SECRET,
      oauth: clientSettings(overrides),
      ticket: await ticket(owner, 'add'),
    });
  }

  // Finishes a sign-in as the `connected` page does: posts the code and
  // state its fragment carries, under `user`'s secure session.
  async function complete(user: string, landing: string) {
    let fragment = new URLSearchParams(new URL(landing).hash.slice(1));
    if (fragment.has('error')) {
      return { error: fragment.get('error')!, text: '' };
    }
    let finished = await request
      .post('/_oauth/connections/complete')
      .set('Authorization', await secureSessionAuth(dbAdapter, user))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-callback',
          attributes: {
            state: fragment.get('state'),
            code: fragment.get('code'),
          },
        },
      });
    let attributes = finished.body.data?.attributes ?? {};
    return {
      keyId: attributes.connected as string | undefined,
      error: attributes.error as string | undefined,
      text: finished.text,
    };
  }

  // Signs `user` in through a client as the secure window does: starts the
  // sign-in, follows the vendor's redirect back to the realm server's
  // callback, which hands the window the code, and finishes it as
  // `completeAs` (the same user, unless a test says otherwise). Answers with
  // the connection made or why not, and every body the browser saw.
  async function connect(
    user: string,
    client: Record<string, unknown>,
    {
      name = 'my account',
      reconnect,
      completeAs = user,
    }: { name?: string; reconnect?: string; completeAs?: string } = {},
  ) {
    let started = await request
      .post('/_oauth/connections')
      .set('Authorization', await secureSessionAuth(dbAdapter, user))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-connect',
          attributes: reconnect ? { reconnect, client } : { name, client },
        },
        meta: {
          ticket: reconnect
            ? await ticket(user, 'replace', { keyId: reconnect })
            : await ticket(user, 'add'),
        },
      });
    if (started.status !== 201) {
      return { started, seen: [started.text] } as any;
    }
    let authorize = await fetch(started.body.data.attributes.authorizeUrl, {
      redirect: 'manual',
    });
    let callback = new URL(authorize.headers.get('location')!);
    let back = await request.get(`${callback.pathname}${callback.search}`);
    let location = back.headers.location as string;
    let finished = await complete(completeAs, location);
    return {
      started,
      callback,
      back,
      location,
      keyId: finished.keyId,
      error: finished.error,
      seen: [started.text, back.text, finished.text],
    };
  }

  // Approves `operation` for `user`, filling its slot from `fill`: the
  // connection or key `keyId` as their own key by default.
  async function approve(
    user: string,
    keyId: string,
    operation = 'me',
    fill: Record<string, { keyId?: string; shareId?: string }> = {
      userKey: { keyId },
    },
  ) {
    let auth = await secureSessionAuth(dbAdapter, user);
    let shown = await request
      .get('/_key-bindings/preview')
      .query({
        realm: realmURL.href,
        module: SERVICE.module,
        name: SERVICE.name,
        operation,
      })
      .set('Authorization', auth);
    let destination = shown.body.data?.attributes?.destination;
    let fingerprint = shown.body.data?.attributes?.slots?.[0]?.fingerprint;
    return await request
      .post('/_key-bindings')
      .set('Authorization', auth)
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'key-binding-approval',
          attributes: {
            realm: realmURL.href,
            operations: [
              {
                codeRef: SERVICE,
                operation,
                expectedDestination: destination,
                slots: Object.fromEntries(
                  Object.entries(fill).map(([slot, from]) => [
                    slot,
                    { ...from, expectedFingerprint: fingerprint },
                  ]),
                ),
              },
            ],
          },
        },
      });
  }

  // Invokes `operation` as a run of the automation acting as `user` would,
  // in a run of its own, and answers the run as it stands after the call.
  async function call(user: string, operation = 'me') {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      user,
      {
        automation: TEST_AUTOMATION_PATH,
        approveBindings: true,
      },
    );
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
            { op: 'invoke', 'boxel:name': operation, href: '/the-service' },
          ],
        }),
      }),
    ))!;
    return {
      status: response.status,
      body: JSON.parse(await response.text()),
      run: (await getAutomationRun(dbAdapter, run.id))!,
    };
  }

  // Asks the realm, as the worker does at a run's admission, whether a run
  // acting as `user` may call what the automation declares, and answers the
  // run as it stands afterwards.
  async function admitRun(user: string) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      user,
      {
        automation: TEST_AUTOMATION_PATH,
        approveBindings: true,
      },
    );
    let response = (await realm.handleAutomation(
      new Request(`${realmURL.href}_run-admission`, {
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${token}`,
        },
      }),
    ))!;
    let body = JSON.parse(await response.text());
    return {
      refusal: body.data?.attributes?.refusal ?? null,
      run: (await getAutomationRun(dbAdapter, run.id))!,
    };
  }

  // Who is told about `run`, and what each fixes, sorted for comparison.
  async function notices(run: AutomationRun) {
    return (await automationCredentialNotices(dbAdapter, run)).map(
      (notice) => ({ ...notice, recipients: [...notice.recipients].sort() }),
    );
  }

  async function runLog(runId: string) {
    return (
      (await dbAdapter.execute(
        `SELECT kind, message FROM automation_run_log WHERE run_id = $1 ORDER BY seq`,
        { bind: [runId] },
      )) as { kind: string; message: string }[]
    ).map(({ kind, message }) => `${kind}: ${message}`);
  }

  async function connectAndApprove(user = OWNER) {
    let client = await addClient(user);
    let { keyId } = await connect(user, { kind: 'own', keyId: client.id });
    let approved = await approve(user, keyId);
    return { client, keyId, approved };
  }

  function refreshes() {
    return provider.tokenRequests.filter((r) => r.grantType === 'refresh_token')
      .length;
  }

  // What an automation run as `payer` is told before it starts, about the
  // operation `operation`: nothing when it would be served, or the refusal.
  async function admission(payer = OWNER, operation = 'me') {
    let refused = await automationAdmission(dbAdapter, {
      core: realm.operationCore,
      realmURL,
      codeRef: SERVICE,
      operation,
      payer,
    });
    return refused
      ? { code: refused.error.code, reason: refused.error.meta?.reason }
      : undefined;
  }

  // What readiness tells `user`'s card about the operation `operation`.
  async function readiness(user = OWNER, operation = 'me') {
    let response = await request
      .post(`${realmURL.pathname}_capabilities`)
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON)
      .set(
        'Authorization',
        `Bearer ${createJWT(realm, user, ['read', 'write'])}`,
      )
      .send({
        checks: [
          {
            target: `${realmURL.href}the-service`,
            operation,
            readiness: true,
          },
        ],
      });
    return response.body.checks?.[0]?.readiness;
  }

  // Allows interactive use of every binding `user` approved, as choosing "On
  // a schedule and when the card is opened" in the approve window does.
  async function allowInteractive(user = OWNER) {
    await dbAdapter.execute(
      `UPDATE key_bindings SET interactive = true WHERE approved_by = $1`,
      { bind: [user] },
    );
  }

  // Invokes `operation` as a card opened by `user` would: interactively.
  async function callInteractive(user: string, operation = 'me') {
    let response = (await realm.handle(
      new Request(`${realmURL.href}_operations`, {
        method: 'POST',
        headers: {
          Accept: OPERATIONS,
          'Content-Type': OPERATIONS,
          Authorization: `Bearer ${createJWT(realm, user, ['read', 'write'])}`,
        },
        body: JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': operation, href: '/the-service' },
          ],
        }),
      }),
    ))!;
    return {
      status: response.status,
      body: JSON.parse(await response.text()),
    };
  }

  async function keyState(keyId: string) {
    let [row] = await dbAdapter.execute(
      `SELECT state FROM user_keys WHERE id = $1`,
      { bind: [keyId] },
    );
    return row?.state;
  }

  test('connecting through a client stores a connection, and no token reaches the browser', async function (assert) {
    let client = await addClient();
    let { started, callback, back, location, keyId, seen } = await connect(
      OWNER,
      {
        kind: 'own',
        keyId: client.id,
      },
    );
    assert.strictEqual(started.status, 201, started.text);
    let [asked] = provider.authorizeRequests;
    assert.strictEqual(asked.get('client_id'), CLIENT_ID);
    assert.strictEqual(asked.get('scope'), 'read:user repo:status');
    assert.strictEqual(asked.get('code_challenge_method'), 'S256');
    assert.strictEqual(
      callback!.pathname,
      '/_oauth/callback',
      'the vendor sends the person back to the realm server',
    );
    assert.strictEqual(back!.status, 302);
    let landing = new URL(location);
    assert.strictEqual(
      `${landing.origin}${landing.pathname}`,
      `${secureOriginURL.href}/connected`,
      'the realm server sends the window on to its connected page',
    );
    assert.strictEqual(landing.search, '', 'with nothing in the query string');
    assert.deepEqual(
      [...new URLSearchParams(landing.hash.slice(1)).keys()].sort(),
      ['code', 'state'],
      'and only the one-use code and the state in the fragment',
    );
    assert.ok(keyId, 'the connected page finished it');
    let [exchange] = provider.tokenRequests;
    assert.strictEqual(exchange.grantType, 'authorization_code');
    assert.ok(exchange.body.get('code_verifier'), 'with a PKCE verifier');
    assert.strictEqual(exchange.body.get('client_secret'), CLIENT_SECRET);
    for (let token of provider.issued) {
      assert.false(
        seen.some((text: string) => text.includes(token)),
        'nothing the browser sees carries a token the vendor issued',
      );
    }

    let listed = await request
      .get(`/_user-keys/${keyId}`)
      .set('Authorization', `Bearer ${createJWT(realm, OWNER, [])}`);
    assert.strictEqual(listed.status, 200, listed.text);
    assert.strictEqual(listed.body.data.attributes.kind, 'oauth-connection');
    assert.strictEqual(listed.body.data.attributes.name, 'my account');
    assert.deepEqual(listed.body.data.attributes.oauth.connection, {
      client: {
        kind: 'own',
        label: 'stub app',
        ref: { kind: 'own', keyId: client.id },
      },
      scopes: 'read:user',
      status: 'active',
    });
    for (let token of provider.issued) {
      assert.false(listed.text.includes(token), 'the listing carries no token');
    }
  });

  test('a sign-in is used once, expires, and a declined one stores nothing', async function (assert) {
    let client = await addClient();
    let { location } = await connect(OWNER, { kind: 'own', keyId: client.id });
    let again = await complete(OWNER, location);
    assert.strictEqual(again.error, 'expired', 'the same state is spent');
    let forged = await complete(
      OWNER,
      `${secureOriginURL.href}/connected#code=x&state=nope`,
    );
    assert.strictEqual(forged.error, 'expired');

    provider.deny = true;
    let declined = await connect(
      OWNER,
      { kind: 'own', keyId: client.id },
      { name: 'declined' },
    );
    assert.strictEqual(declined.error, 'denied');
    let rows = await dbAdapter.execute(
      `SELECT name FROM user_keys WHERE owner = $1 AND kind = 'oauth-connection'`,
      { bind: [OWNER] },
    );
    assert.deepEqual(
      rows.map((r) => r.name),
      ['my account'],
    );
  });

  test('starting a sign-in takes the secure window and a ticket', async function (assert) {
    let client = await addClient();
    let appSession = await request
      .post('/_oauth/connections')
      .set('Authorization', `Bearer ${createJWT(realm, OWNER, [])}`)
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-connect',
          attributes: { name: 'x', client: { kind: 'own', keyId: client.id } },
        },
        meta: { ticket: await ticket(OWNER, 'add') },
      });
    assert.strictEqual(appSession.status, 403, 'the app session is refused');
    let noTicket = await request
      .post('/_oauth/connections')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-connect',
          attributes: { name: 'x', client: { kind: 'own', keyId: client.id } },
        },
      });
    assert.strictEqual(noTicket.status, 403);
    let othersClient = await connect(TEAMMATE, {
      kind: 'own',
      keyId: client.id,
    });
    assert.strictEqual(
      othersClient.started.status,
      404,
      "another person's own client isn't theirs to connect through",
    );
  });

  test('an approved connection sends a minted access token under its grant, and refreshes it near expiry', async function (assert) {
    let { keyId, approved } = await connectAndApprove();
    assert.strictEqual(approved.status, 201, approved.text);
    assert.strictEqual(
      approved.body.data[0].meta.grant.destination,
      `${PROVIDER}/api/`,
    );
    let [grant] = await dbAdapter.execute(
      `SELECT g.id FROM user_key_grants g WHERE g.key_id = $1`,
      { bind: [keyId] },
    );
    assert.ok(grant, 'the approval made a grant of the connection');

    let first = await call(OWNER);
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    let sent = provider.apiCalls[0].token;
    assert.ok(sent?.startsWith('access_'), 'an access token was sent');
    assert.strictEqual(refreshes(), 0, 'the exchange gave the first token');

    await call(OWNER);
    assert.strictEqual(provider.apiCalls[1].token, sent, 'reused while fresh');
    assert.strictEqual(refreshes(), 0);

    clock += 3600 * 1000 - 30 * 1000;
    let refreshed = await call(OWNER);
    assert.strictEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.strictEqual(refreshes(), 1, 'refreshed ahead of expiry');
    assert.notStrictEqual(provider.apiCalls[2].token, sent);

    // The vendor rotated the refresh token; the next refresh spends the new
    // one, which only works if it was stored.
    clock += 3600 * 1000;
    let again = await call(OWNER);
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(refreshes(), 2);
  });

  test('concurrent calls that need a refresh mint once', async function (assert) {
    await connectAndApprove();
    await call(OWNER);
    clock += 3600 * 1000;
    provider.tokenDelayMs = 150;
    let results = await Promise.all(
      Array.from({ length: 5 }, () => call(OWNER)),
    );
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200, 200, 200, 200],
    );
    assert.strictEqual(refreshes(), 1, 'one refresh served all five');
    assert.strictEqual(
      new Set(provider.apiCalls.slice(1).map((c) => c.token)).size,
      1,
      'all five sent the one new token',
    );
  });

  test('invalid_grant marks the connection rejected until its owner reconnects', async function (assert) {
    let { client, keyId } = await connectAndApprove();
    provider.revokeRefreshTokens();
    clock += 3600 * 1000;
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    let [error] = refused.body.errors;
    assert.strictEqual(error.code, 'credential-rejected');
    assert.strictEqual(error.meta.reason, 'rejected');
    assert.strictEqual(error.meta.destination, `${PROVIDER}/api/`);
    assert.strictEqual(await keyState(keyId), 'rejected');

    let before = provider.tokenRequests.length;
    let still = await call(OWNER);
    assert.strictEqual(still.status, 424);
    assert.strictEqual(
      provider.tokenRequests.length,
      before,
      'a rejected connection is refused without asking the vendor',
    );

    let reconnected = await connect(
      OWNER,
      { kind: 'own', keyId: client.id },
      { reconnect: keyId },
    );
    assert.strictEqual(reconnected.keyId, keyId);
    assert.strictEqual(await keyState(keyId), 'active');
    let served = await call(OWNER);
    assert.strictEqual(
      served.status,
      200,
      'the binding and grant serve the reconnected sign-in as they were',
    );
  });

  test('invalid_client breaks the client and every connection through it needs an administrator', async function (assert) {
    let { client, keyId } = await connectAndApprove();
    provider.clients = [{ clientId: CLIENT_ID, clientSecret: ROTATED_SECRET }];
    clock += 3600 * 1000;
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
    let listed = await request
      .get(`/_user-keys/${keyId}`)
      .set('Authorization', `Bearer ${createJWT(realm, OWNER, [])}`);
    assert.strictEqual(
      listed.body.data.attributes.oauth.connection.status,
      'needs-admin',
    );
    assert.strictEqual(
      await keyState(keyId),
      'active',
      'the connection itself was not refused',
    );

    // Rotating the client's secret reaches the connection.
    await replaceUserKeyValue(dbAdapter, keyring, {
      owner: OWNER,
      id: client.id,
      value: ROTATED_SECRET,
      ticket: await ticket(OWNER, 'replace', { keyId: client.id }),
    });
    let served = await call(OWNER);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
    assert.strictEqual(
      provider.tokenRequests.at(-1)!.body.get('client_secret'),
      ROTATED_SECRET,
    );
  });

  test('a token endpoint that fails is retried, and unavailable once retries run out', async function (assert) {
    await connectAndApprove();
    clock += 3600 * 1000;
    provider.fail = [{ status: 503 }, { error: 'temporarily_unavailable' }];
    let served = await call(OWNER);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
    assert.strictEqual(refreshes(), 3, 'two failures, then the refresh');

    clock += 3600 * 1000;
    provider.fail = [{ status: 502 }, { status: 503 }, { status: 500 }];
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424);
    assert.strictEqual(refused.body.errors[0].meta.reason, 'unavailable');
  });

  test('an automation is admitted for a connection that can mint, and refused at admission once its vendor refuses it', async function (assert) {
    let { keyId } = await connectAndApprove();
    await allowInteractive();
    assert.strictEqual(await admission(), undefined, 'a working connection');
    assert.strictEqual(await readiness(), 'ready');

    provider.revokeRefreshTokens();
    clock += 3600 * 1000;
    assert.strictEqual((await call(OWNER)).status, 424);
    assert.strictEqual(await keyState(keyId), 'rejected');

    let asked = provider.tokenRequests.length;
    assert.deepEqual(await admission(), {
      code: 'credential-rejected',
      reason: 'rejected',
    });
    assert.strictEqual(
      provider.tokenRequests.length,
      asked,
      'admission asks the vendor nothing',
    );
    assert.strictEqual(
      await readiness(),
      'credential-rejected',
      'its owner signs in again',
    );
  });

  test('an automation is refused at admission once an access-only token has expired', async function (assert) {
    provider.issueRefreshTokens = false;
    provider.expiresIn = 600;
    await connectAndApprove();
    await allowInteractive();
    assert.strictEqual(await admission(), undefined, 'a token still in date');
    assert.strictEqual(await readiness(), 'ready');

    clock += 601 * 1000;
    assert.deepEqual(await admission(), {
      code: 'credential-rejected',
      reason: 'rejected',
    });
    assert.strictEqual(await readiness(), 'credential-rejected');
    assert.strictEqual(
      (await call(OWNER)).body.errors[0].meta.reason,
      'rejected',
      'the call is refused for the same reason',
    );
  });

  test('an automation is refused at admission with needs-admin while the client a connection signs in through is broken', async function (assert) {
    let { client, keyId } = await connectAndApprove();
    await allowInteractive();
    provider.clients = [{ clientId: CLIENT_ID, clientSecret: ROTATED_SECRET }];
    clock += 3600 * 1000;
    assert.strictEqual(
      (await call(OWNER)).body.errors[0].meta.reason,
      'needs-admin',
      'the vendor refused the client, which breaks it',
    );

    let events: KeyGrantEvent[] = [];
    setKeyGrantSink((event) => events.push(event));
    try {
      assert.deepEqual(await admission(), {
        code: 'credential-rejected',
        reason: 'needs-admin',
      });
      assert.strictEqual(
        await readiness(),
        'needs-admin',
        'the connection is fine; the client needs its administrator',
      );
      assert.deepEqual(events, [], 'admission and readiness record nothing');

      let asked = provider.tokenRequests.length;
      assert.strictEqual(
        (await call(OWNER)).body.errors[0].meta.reason,
        'needs-admin',
      );
      assert.strictEqual(
        provider.tokenRequests.length,
        asked,
        'the next call is refused without asking the vendor',
      );
      assert.deepEqual(
        events,
        [
          {
            event: 'mint-failed',
            key: keyId,
            kind: 'oauth-connection',
            host: `127.0.0.1:${PROVIDER_PORT}`,
            realm: realmURL.href,
            reason: 'needs-admin',
          },
        ],
        'and is recorded as a refused mint',
      );
    } finally {
      setKeyGrantSink(undefined);
    }
    await replaceUserKeyValue(dbAdapter, keyring, {
      owner: OWNER,
      id: client.id,
      value: ROTATED_SECRET,
      ticket: await ticket(OWNER, 'replace', { keyId: client.id }),
    });
    assert.strictEqual(
      await admission(),
      undefined,
      'a client whose secret is replaced is admitted again',
    );
    assert.strictEqual(await readiness(), 'ready');
  });

  test('an automation is refused at admission with needs-admin while the share of the client a connection signs in through is suspended', async function (assert) {
    let shared = await addClient(OWNER, {}, 'team app');
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: shared.id,
      label: 'Team app',
      ticket: await ticket(OWNER, 'share', {
        keyId: shared.id,
        realm: realmURL,
      }),
    });
    let { keyId } = await connect(TEAMMATE, {
      kind: 'share',
      shareId: share.id,
    });
    await approve(TEAMMATE, keyId!);
    assert.strictEqual(await admission(TEAMMATE), undefined);
    await suspendShare(dbAdapter, { user: OWNER, shareId: share.id });
    assert.deepEqual(await admission(TEAMMATE), {
      code: 'credential-rejected',
      reason: 'needs-admin',
    });
    await allowInteractive(TEAMMATE);
    assert.strictEqual(await readiness(TEAMMATE), 'needs-admin');
  });

  test('an automation is admitted for a client_credentials client that can mint, and refused at admission once it is broken or deleted', async function (assert) {
    let machine = await addClient(
      OWNER,
      { grantType: 'client_credentials', authorizeUrl: undefined },
      'machine',
    );
    assert.strictEqual((await approve(OWNER, machine.id)).status, 201);
    await allowInteractive();
    assert.strictEqual(await admission(), undefined, 'a working client');
    assert.strictEqual(await readiness(), 'ready');

    // What the vendor refusing the client's credentials leaves behind.
    await dbAdapter.execute(
      `UPDATE oauth_clients SET state = 'broken', broken_at = NOW() WHERE key_id = $1`,
      { bind: [machine.id] },
    );
    assert.deepEqual(await admission(), {
      code: 'credential-rejected',
      reason: 'needs-admin',
    });
    assert.strictEqual(await readiness(), 'needs-admin');
    assert.strictEqual(
      (await call(OWNER)).body.errors[0].meta.reason,
      'needs-admin',
      'the call is refused for the same reason',
    );

    await deleteUserKey(dbAdapter, {
      owner: OWNER,
      id: machine.id,
      ticket: await ticket(OWNER, 'delete', { keyId: machine.id }),
    });
    assert.deepEqual(
      await admission(),
      { code: 'binding-not-approved', reason: undefined },
      'a deleted client takes its grant with it',
    );
  });

  test("an interactive call through a connection that can't mint is refused before it counts against the key", async function (assert) {
    let { client, keyId } = await connectAndApprove();
    await allowInteractive();
    await dbAdapter.execute(
      `UPDATE user_keys SET daily_budget = 1 WHERE id = $1`,
      { bind: [keyId] },
    );
    provider.clients = [{ clientId: CLIENT_ID, clientSecret: ROTATED_SECRET }];
    clock += 3600 * 1000;
    // An automation's call breaks the client and counts against nothing.
    assert.strictEqual(
      (await call(OWNER)).body.errors[0].meta.reason,
      'needs-admin',
    );

    let refused = await callInteractive(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');

    await replaceUserKeyValue(dbAdapter, keyring, {
      owner: OWNER,
      id: client.id,
      value: ROTATED_SECRET,
      ticket: await ticket(OWNER, 'replace', { keyId: client.id }),
    });
    let served = await callInteractive(OWNER);
    assert.strictEqual(
      served.status,
      200,
      `the refused call left the budget of one unspent: ${JSON.stringify(served.body)}`,
    );
    let over = await callInteractive(OWNER);
    assert.strictEqual(
      over.body.errors?.[0]?.code,
      'over-budget',
      'the budget is one call',
    );
  });

  test('a client shared into a realm gives each teammate their own connection, and follows the share', async function (assert) {
    let client = await addClient(OWNER);
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: client.id,
      label: 'Team GitHub app',
      ticket: await ticket(OWNER, 'share', {
        keyId: client.id,
        realm: realmURL,
      }),
    });
    let offered = await request
      .get('/_oauth/clients')
      .query({ realm: realmURL.href, destination: `${PROVIDER}/api/` })
      .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
    assert.strictEqual(offered.status, 200, offered.text);
    assert.deepEqual(
      offered.body.data.map((c: any) => [
        c.attributes.kind,
        c.attributes.label,
        c.attributes.scopes,
      ]),
      [['share', 'Team GitHub app', 'read:user repo:status']],
      'connect mode offers the shared client and what it asks for',
    );
    assert.false(offered.text.includes(CLIENT_SECRET));

    let mine = await connect(OWNER, { kind: 'own', keyId: client.id });
    let theirs = await connect(TEAMMATE, { kind: 'share', shareId: share.id });
    let teammateKey = theirs.keyId!;
    assert.notStrictEqual(mine.keyId, teammateKey);
    let [row] = await dbAdapter.execute(
      `SELECT owner FROM user_keys WHERE id = $1`,
      { bind: [teammateKey] },
    );
    assert.strictEqual(row.owner, TEAMMATE, 'the connection is the teammate’s');

    let approved = await approve(TEAMMATE, teammateKey);
    assert.strictEqual(approved.status, 201, approved.text);
    let served = await call(TEAMMATE);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));

    await suspendShare(dbAdapter, { user: OWNER, shareId: share.id });
    clock += 3600 * 1000;
    let suspended = await call(TEAMMATE);
    assert.strictEqual(suspended.status, 424);
    assert.strictEqual(suspended.body.errors[0].meta.reason, 'needs-admin');
  });

  test('a connection is never shared; its client is', async function (assert) {
    let { keyId } = await connectAndApprove();
    try {
      await shareKey(dbAdapter, {
        owner: OWNER,
        realm: realmURL.href,
        keyId,
        label: 'my sign-in',
        ticket: await ticket(OWNER, 'share', { keyId, realm: realmURL }),
      });
      assert.ok(false, 'sharing a connection should be refused');
    } catch (e: any) {
      assert.strictEqual(e.status, 400);
      assert.true(/never shared/.test(e.message), e.message);
    }
  });

  test("a connection's token goes only to a destination it was granted, never a token endpoint", async function (assert) {
    let { keyId } = await connectAndApprove();
    let elsewhere = await call(OWNER, 'elsewhere');
    assert.strictEqual(elsewhere.status, 409, JSON.stringify(elsewhere.body));
    assert.strictEqual(elsewhere.body.errors[0].code, 'binding-not-approved');
    assert.false(
      provider.apiCalls.some((c) => c.host.startsWith('localhost')),
      'nothing reached the other host',
    );

    let probe = await approve(OWNER, keyId, 'probe');
    assert.strictEqual(probe.status, 400, probe.text);
    assert.true(
      probe.text.includes('token endpoint'),
      'a destination covering the token endpoint is never granted',
    );
  });

  test('a client people sign in through is never sent; a client_credentials client mints its own token', async function (assert) {
    let signIn = await addClient(OWNER);
    let refused = await approve(OWNER, signIn.id);
    assert.strictEqual(refused.status, 400, refused.text);

    let machine = await addClient(
      OWNER,
      { grantType: 'client_credentials', authorizeUrl: undefined },
      'machine',
    );
    let approved = await approve(OWNER, machine.id);
    assert.strictEqual(approved.status, 201, approved.text);
    let served = await call(OWNER);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
    assert.strictEqual(
      provider.tokenRequests.at(-1)!.grantType,
      'client_credentials',
    );
    assert.ok(provider.apiCalls[0].token?.startsWith('access_'));
  });

  test('a platform client is offered to everyone and connected through like any other', async function (assert) {
    let platform = await addPlatformClient(dbAdapter, keyring, {
      name: 'stub',
      label: 'Boxel (read-only)',
      secret: CLIENT_SECRET,
      oauth: clientSettings(),
      note: 'adding the platform client for tests',
    });
    let offered = await request
      .get('/_oauth/clients')
      .query({ destination: `${PROVIDER}/api/` })
      .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
    assert.deepEqual(
      offered.body.data.map((c: any) => [
        c.attributes.label,
        c.attributes.name,
      ]),
      [['Boxel (read-only)', 'stub']],
    );
    let connected = await connect(TEAMMATE, {
      kind: 'platform',
      clientId: platform.id,
    });
    let keyId = connected.keyId!;
    assert.ok(keyId, connected.error);
    let approved = await approve(TEAMMATE, keyId);
    assert.strictEqual(approved.status, 201, approved.text);
    let served = await call(TEAMMATE);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
  });

  test("a client shared into the realm is offered in place of the platform's, ahead of the person's own", async function (assert) {
    await addPlatformClient(dbAdapter, keyring, {
      name: 'stub',
      label: 'Boxel (read-only)',
      secret: CLIENT_SECRET,
      oauth: clientSettings(),
      note: 'adding the platform client for tests',
    });
    await addClient(TEAMMATE, {}, 'my app');
    let offered = async () =>
      (
        await request
          .get('/_oauth/clients')
          .query({ realm: realmURL.href, destination: `${PROVIDER}/api/` })
          .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`)
      ).body.data.map((c: any) => [c.attributes.kind, c.attributes.label]);

    assert.deepEqual(
      await offered(),
      [
        ['platform', 'Boxel (read-only)'],
        ['own', 'my app'],
      ],
      "with no client shared into the realm, the platform's comes first",
    );

    let client = await addClient(OWNER);
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: client.id,
      label: 'Team GitHub app',
      ticket: await ticket(OWNER, 'share', {
        keyId: client.id,
        realm: realmURL,
      }),
    });
    assert.deepEqual(
      await offered(),
      [
        ['share', 'Team GitHub app'],
        ['own', 'my app'],
      ],
      "the realm's shared client takes the platform's place",
    );

    // Opened for the realm alone, with no destination: a platform client
    // for another service is still offered beside the shared one.
    await addPlatformClient(dbAdapter, keyring, {
      name: 'other-service',
      label: 'Other service',
      secret: CLIENT_SECRET,
      oauth: clientSettings({ apiHosts: [`${OTHER_HOST}/api/`] }),
      note: 'adding the platform client for tests',
    });
    let realmOnly = await request
      .get('/_oauth/clients')
      .query({ realm: realmURL.href })
      .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
    assert.deepEqual(
      realmOnly.body.data.map((c: any) => [
        c.attributes.kind,
        c.attributes.label,
      ]),
      [
        ['share', 'Team GitHub app'],
        ['platform', 'Other service'],
        ['own', 'my app'],
      ],
      "a shared client hides only the platform's client for the same service",
    );

    let elsewhere = await request
      .get('/_oauth/clients')
      .query({ destination: `${PROVIDER}/api/` })
      .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
    assert.deepEqual(
      elsewhere.body.data.map((c: any) => c.attributes.kind),
      ['platform', 'own'],
      "outside the realm, the platform's client is offered",
    );

    await suspendShare(dbAdapter, { user: OWNER, shareId: share.id });
    assert.deepEqual(
      (await offered()).map(([kind]: [string]) => kind),
      ['platform', 'own'],
      "a suspended share gives the platform's client back its place",
    );
  });

  test('a client that names no API hosts is offered for any destination', async function (assert) {
    await addClient(TEAMMATE, { apiHosts: [] }, 'hostless app');
    let offered = await request
      .get('/_oauth/clients')
      .query({ destination: `${OTHER_HOST}/api/` })
      .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
    assert.deepEqual(
      offered.body.data
        .filter((c: any) => c.attributes.kind === 'own')
        .map((c: any) => c.attributes.label),
      ['hostless app'],
      'it is held to no API hosts, as its connections are not when sent',
    );
  });

  test('a sign-in finishes only for the person who started it', async function (assert) {
    // Someone starts a sign-in and gets another person to approve it at the
    // vendor: the code comes back to the other person's window.
    let client = await addClient(TEAMMATE, {}, 'their app');
    let hijack = await connect(
      TEAMMATE,
      { kind: 'own', keyId: client.id },
      { completeAs: OWNER },
    );
    assert.strictEqual(hijack.error, 'expired');
    assert.strictEqual(
      provider.tokenRequests.length,
      0,
      'the code was never exchanged',
    );
    let rows = await dbAdapter.execute(
      `SELECT owner FROM user_keys WHERE kind = 'oauth-connection'`,
    );
    assert.deepEqual(rows, [], 'nothing was stored for anyone');
  });

  test('a sign-in the CLI starts names its listener, which the callback passes on, and the CLI finishes it with its own session', async function (assert) {
    let client = await addClient();
    let cliAuth = await secureSessionAuth(dbAdapter, OWNER, { client: 'cli' });
    let cli = { port: 51234, state: 'c'.repeat(32) };
    let start = async (auth: string, attributes: Record<string, unknown>) =>
      await request
        .post('/_oauth/connections')
        .set('Authorization', auth)
        .set('Content-Type', 'application/json')
        .send({
          data: {
            type: 'oauth-connect',
            attributes: {
              name: 'from the terminal',
              client: { kind: 'own', keyId: client.id },
              ...attributes,
            },
          },
          meta: { ticket: await ticket(OWNER, 'add') },
        });

    let fromWindow = await request
      .post('/_oauth/connections')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-connect',
          attributes: {
            name: 'from the window',
            client: { kind: 'own', keyId: client.id },
            cli,
          },
        },
        meta: { ticket: await ticket(OWNER, 'add') },
      });
    assert.strictEqual(fromWindow.status, 400, 'only the CLI names a listener');
    let badListener = await start(cliAuth, { cli: { port: 0, state: 'x' } });
    assert.strictEqual(badListener.status, 400, badListener.text);

    let started = await start(cliAuth, { cli });
    assert.strictEqual(started.status, 201, started.text);
    let authorize = await fetch(started.body.data.attributes.authorizeUrl, {
      redirect: 'manual',
    });
    let callback = new URL(authorize.headers.get('location')!);
    let back = await request.get(`${callback.pathname}${callback.search}`);
    let landing = new URL(back.headers.location as string);
    let fragment = new URLSearchParams(landing.hash.slice(1));
    assert.deepEqual(
      [...fragment.keys()].sort(),
      ['cli_port', 'cli_state', 'code', 'state'],
      'the page is told where the CLI waits, beside the code and state',
    );
    assert.strictEqual(fragment.get('cli_port'), '51234');
    assert.strictEqual(fragment.get('cli_state'), cli.state);

    let finished = await request
      .post('/_oauth/connections/complete')
      .set('Authorization', cliAuth)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-callback',
          attributes: {
            state: fragment.get('state'),
            code: fragment.get('code'),
          },
        },
      });
    assert.strictEqual(finished.status, 201, finished.text);
    let keyId = finished.body.data.attributes.connected;
    assert.ok(keyId);
    for (let token of provider.issued) {
      assert.notOk(finished.text.includes(token), 'no token reaches the CLI');
    }

    // Once the sign-in is spent, the callback names no listener for it.
    let again = await request.get(`${callback.pathname}${callback.search}`);
    assert.false(
      new URL(again.headers.location as string).hash.includes('cli_port'),
    );
  });

  test("GitHub's own error codes are classified", async function (assert) {
    let { keyId } = await connectAndApprove();
    clock += 3600 * 1000;
    provider.fail = [{ error: 'bad_refresh_token' }];
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'rejected');
    assert.strictEqual(await keyState(keyId), 'rejected');
  });

  test("GitHub's refused client credentials break the client", async function (assert) {
    await connectAndApprove();
    clock += 3600 * 1000;
    provider.fail = [{ error: 'incorrect_client_credentials' }];
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
  });

  test('a refused grant after an attempt the vendor may have acted on is unavailable, not rejected', async function (assert) {
    let { keyId } = await connectAndApprove();
    clock += 3600 * 1000;
    provider.fail = [{ status: 502 }, { error: 'invalid_grant' }];
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'unavailable');
    assert.strictEqual(
      await keyState(keyId),
      'active',
      'the first attempt may have spent the refresh token',
    );
  });

  test("another person's client fences off nothing for anyone else's keys", async function (assert) {
    // A client whose token URL names the API host itself.
    await addClient(
      TEAMMATE,
      { tokenUrl: `${PROVIDER}/api/token` },
      'squatting app',
    );
    let { approved } = await connectAndApprove(OWNER);
    assert.strictEqual(approved.status, 201, approved.text);
  });

  test('a cached token stops serving the moment its client does', async function (assert) {
    let client = await addClient(OWNER);
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: client.id,
      label: 'Team app',
      ticket: await ticket(OWNER, 'share', {
        keyId: client.id,
        realm: realmURL,
      }),
    });
    let { keyId } = await connect(TEAMMATE, {
      kind: 'share',
      shareId: share.id,
    });
    await approve(TEAMMATE, keyId!);
    assert.strictEqual((await call(TEAMMATE)).status, 200);
    await suspendShare(dbAdapter, { user: OWNER, shareId: share.id });
    let refused = await call(TEAMMATE);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
  });

  test('a refresh by another process makes this one mint again', async function (assert) {
    let { keyId } = await connectAndApprove();
    await call(OWNER);
    assert.strictEqual(refreshes(), 0);
    // What another process's refresh leaves behind.
    await dbAdapter.execute(
      `UPDATE oauth_connections SET generation = generation + 1 WHERE key_id = $1`,
      { bind: [keyId] },
    );
    let served = await call(OWNER);
    assert.strictEqual(served.status, 200, JSON.stringify(served.body));
    assert.strictEqual(refreshes(), 1, 'its cached token may be revoked');
    let [row] = await dbAdapter.execute(
      `SELECT refreshing_until FROM oauth_connections WHERE key_id = $1`,
      { bind: [keyId] },
    );
    assert.strictEqual(row.refreshing_until, null, 'the lease is released');
  });

  test('an access token issued with no refresh token stops serving when it expires', async function (assert) {
    provider.issueRefreshTokens = false;
    provider.expiresIn = 600;
    let { keyId } = await connectAndApprove();
    assert.strictEqual((await call(OWNER)).status, 200);
    clock += 601 * 1000;
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'rejected');
    assert.ok(keyId);
  });

  test('a reconnect signs in through the same client, and lists only that one', async function (assert) {
    let { keyId } = await connectAndApprove();
    let other = await addClient(OWNER, {}, 'another app');
    let moved = await connect(
      OWNER,
      { kind: 'own', keyId: other.id },
      { reconnect: keyId },
    );
    assert.strictEqual(moved.started.status, 409, moved.started.text);
    let listed = await request
      .get('/_oauth/clients')
      .query({ reconnect: keyId })
      .set('Authorization', `Bearer ${createJWT(realm, OWNER, [])}`);
    assert.deepEqual(
      listed.body.data.map((c: any) => c.attributes.label),
      ['stub app'],
    );
  });

  test('a minting key gets fresh grant markers when what it mints with changes', async function (assert) {
    let { client, keyId } = await connectAndApprove();
    let nonce = async () =>
      (
        await dbAdapter.execute(
          `SELECT encode(value_nonce, 'hex') AS nonce FROM user_key_grants WHERE key_id = $1`,
          { bind: [keyId] },
        )
      )[0].nonce;
    let before = await nonce();
    await connect(
      OWNER,
      { kind: 'own', keyId: client.id },
      { reconnect: keyId },
    );
    assert.notStrictEqual(await nonce(), before, 'a reconnect reseals');
    assert.strictEqual((await call(OWNER)).status, 200, 'and still sends');
  });
  test('a client swapped into a share never receives the refresh tokens another client was issued', async function (assert) {
    let client = await addClient(OWNER);
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: client.id,
      label: 'Team app',
      ticket: await ticket(OWNER, 'share', {
        keyId: client.id,
        realm: realmURL,
      }),
    });
    let { keyId } = await connect(OWNER, { kind: 'share', shareId: share.id });
    await approve(OWNER, keyId!);
    assert.strictEqual((await call(OWNER)).status, 200);

    // Another writer suspends the share and swaps their own app into it,
    // one whose token endpoint they could read.
    provider.clients.push({ clientId: 'their-app', clientSecret: 'theirs' });
    let theirs = await addOAuthClient(dbAdapter, keyring, {
      owner: TEAMMATE,
      name: 'their app',
      value: 'theirs',
      oauth: clientSettings({ clientId: 'their-app' }),
      ticket: await ticket(TEAMMATE, 'add'),
    });
    await suspendShare(dbAdapter, { user: TEAMMATE, shareId: share.id });
    await swapKeyIntoShare(dbAdapter, keyring, {
      user: TEAMMATE,
      shareId: share.id,
      keyId: theirs.id,
      ticket: (
        await mintKeyWriteTicket(dbAdapter, TEAMMATE, {
          action: 'swap',
          keyId: theirs.id,
          realmURL: null,
          shareId: share.id,
        })
      ).ticket,
      via: 'window',
    });

    clock += 3600 * 1000;
    let before = provider.tokenRequests.length;
    let refused = await call(OWNER);
    assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
    assert.strictEqual(
      provider.tokenRequests.length,
      before,
      'no refresh token went to the swapped-in app',
    );
  });
  test('a sign-in started before a share is swapped to another app never sends its code to that app', async function (assert) {
    let client = await addClient(OWNER);
    let share = await shareKey(dbAdapter, {
      owner: OWNER,
      realm: realmURL.href,
      keyId: client.id,
      label: 'Team app',
      ticket: await ticket(OWNER, 'share', {
        keyId: client.id,
        realm: realmURL,
      }),
    });
    // The teammate starts signing in through the share...
    let started = await request
      .post('/_oauth/connections')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'oauth-connect',
          attributes: {
            name: 'mid-swap',
            client: { kind: 'share', shareId: share.id },
          },
        },
        meta: { ticket: await ticket(OWNER, 'add') },
      });
    assert.strictEqual(started.status, 201, started.text);

    // ...and before they finish, another writer swaps their own app in.
    provider.clients.push({ clientId: 'their-app', clientSecret: 'theirs' });
    let theirs = await addOAuthClient(dbAdapter, keyring, {
      owner: TEAMMATE,
      name: 'their app',
      value: 'theirs',
      oauth: clientSettings({ clientId: 'their-app' }),
      ticket: await ticket(TEAMMATE, 'add'),
    });
    await suspendShare(dbAdapter, { user: TEAMMATE, shareId: share.id });
    await swapKeyIntoShare(dbAdapter, keyring, {
      user: TEAMMATE,
      shareId: share.id,
      keyId: theirs.id,
      ticket: (
        await mintKeyWriteTicket(dbAdapter, TEAMMATE, {
          action: 'swap',
          keyId: theirs.id,
          realmURL: null,
          shareId: share.id,
        })
      ).ticket,
      via: 'window',
    });

    let authorize = await fetch(started.body.data.attributes.authorizeUrl, {
      redirect: 'manual',
    });
    let callback = new URL(authorize.headers.get('location')!);
    let back = await request.get(`${callback.pathname}${callback.search}`);
    let finished = await complete(OWNER, back.headers.location);
    assert.strictEqual(finished.error, 'failed');
    assert.strictEqual(
      provider.tokenRequests.length,
      0,
      'the code and verifier went nowhere',
    );
  });

  module('in an unattended run', function () {
    // A client shared into the realm by OWNER, which TEAMMATE connects
    // through and approves the operation for.
    async function teammateThroughSharedClient() {
      let shared = await addClient(OWNER, {}, 'team app');
      let share = await shareKey(dbAdapter, {
        owner: OWNER,
        realm: realmURL.href,
        keyId: shared.id,
        label: 'Team app',
        ticket: await ticket(OWNER, 'share', {
          keyId: shared.id,
          realm: realmURL,
        }),
      });
      let { keyId } = await connect(TEAMMATE, {
        kind: 'share',
        shareId: share.id,
      });
      await approve(TEAMMATE, keyId!);
      return { shared, share, keyId: keyId as string };
    }

    test('a connection its vendor refuses ends the run, and tells the payer to reconnect until they do', async function (assert) {
      let { client, keyId } = await connectAndApprove();
      provider.revokeRefreshTokens();
      clock += 3600 * 1000;
      let refused = await call(OWNER);
      assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.errors[0].meta.reason, 'rejected');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.strictEqual(refused.run.errorReason, 'credential-rejected');
      assert.deepEqual(refused.run.credentialRefusal, {
        reason: 'rejected',
        subject: { kind: 'key', id: keyId },
      });
      assert.deepEqual(await notices(refused.run), [
        { kind: 'reconnect', recipients: [OWNER], keyId },
      ]);

      await connect(
        OWNER,
        { kind: 'own', keyId: client.id },
        { reconnect: keyId },
      );
      assert.deepEqual(
        await notices(refused.run),
        [],
        'the notice ends once the payer reconnects',
      );
    });

    test('a deleted client ends the run, and tells the payer to connect again through another', async function (assert) {
      let { client, keyId } = await connectAndApprove();
      await deleteUserKey(dbAdapter, {
        owner: OWNER,
        id: client.id,
        ticket: await ticket(OWNER, 'delete', { keyId: client.id }),
      });
      let refused = await call(OWNER);
      assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(refused.run.credentialRefusal, {
        reason: 'needs-admin',
        subject: { kind: 'key', id: keyId },
      });
      assert.deepEqual(await notices(refused.run), [
        { kind: 'connect-again', recipients: [OWNER], keyId },
      ]);
    });

    test("a broken client ends the run needing an administrator, and tells the client's owner until they replace its secret", async function (assert) {
      let { shared, keyId } = await teammateThroughSharedClient();
      assert.strictEqual((await call(TEAMMATE)).status, 200);
      provider.clients = [
        { clientId: CLIENT_ID, clientSecret: ROTATED_SECRET },
      ];
      clock += 3600 * 1000;
      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.strictEqual(refused.run.errorReason, 'credential-rejected');
      assert.deepEqual(refused.run.credentialRefusal, {
        reason: 'needs-admin',
        subject: { kind: 'key', id: keyId },
      });
      assert.deepEqual(
        await notices(refused.run),
        [{ kind: 'fix-client', recipients: [OWNER], clientKeyId: shared.id }],
        "the client's owner is told, not the payer",
      );

      await replaceUserKeyValue(dbAdapter, keyring, {
        owner: OWNER,
        id: shared.id,
        value: ROTATED_SECRET,
        ticket: await ticket(OWNER, 'replace', { keyId: shared.id }),
      });
      assert.deepEqual(
        await notices(refused.run),
        [],
        'the notice ends once the client works again',
      );
    });

    test("a suspended share of the client is recorded at admission, and tells the realm's direct writers", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      await suspendShare(dbAdapter, { user: OWNER, shareId: share.id });
      let admitted = await admitRun(TEAMMATE);
      assert.strictEqual(admitted.refusal?.code, 'credential-rejected');
      assert.deepEqual(
        admitted.run.credentialRefusal,
        { reason: 'needs-admin', subject: { kind: 'key', id: keyId } },
        'admission records the credential on the run',
      );
      assert.strictEqual(
        admitted.run.state,
        'running',
        'the worker ends a run its admission refused',
      );

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.run.state, 'error');
      assert.deepEqual(await notices(refused.run), [
        {
          kind: 'fix-share',
          // The realm's own user is a bot account, never a direct writer.
          recipients: [OWNER, TEAMMATE].sort(),
          shareId: share.id,
        },
      ]);
    });

    // A realm administrator suspends a share and swaps `keyId`, one of their
    // own keys, into it.
    async function swapIntoShare(user: string, shareId: string, keyId: string) {
      await suspendShare(dbAdapter, { user, shareId });
      await swapKeyIntoShare(dbAdapter, keyring, {
        user,
        shareId,
        keyId,
        ticket: (
          await mintKeyWriteTicket(dbAdapter, user, {
            action: 'swap',
            keyId,
            realmURL: null,
            shareId,
          })
        ).ticket,
        via: 'window',
      });
    }

    // Another sign-in app of OWNER's, which the stub vendor knows.
    async function anotherApp() {
      provider.clients.push({ clientId: 'their-app', clientSecret: 'theirs' });
      return await addOAuthClient(dbAdapter, keyring, {
        owner: OWNER,
        name: 'their app',
        value: 'theirs',
        oauth: clientSettings({ clientId: 'their-app' }),
        ticket: await ticket(OWNER, 'add'),
      });
    }

    async function reconnectable(user: string, keyId: string) {
      let listed = await request
        .get('/_oauth/clients')
        .query({ reconnect: keyId })
        .set('Authorization', `Bearer ${createJWT(realm, user, [])}`);
      return listed.body.data.map((c: any) => c.attributes.clientId);
    }

    test("a share swapped to another app ends the run, and tells the payer to reconnect through the share's app until they do", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      assert.strictEqual((await call(TEAMMATE)).status, 200);
      let theirs = await anotherApp();
      await swapIntoShare(OWNER, share.id, theirs.id);

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(
        await notices(refused.run),
        [
          {
            kind: 'reconnect',
            recipients: [TEAMMATE],
            keyId,
            cause: 'app-replaced',
          },
        ],
        "the payer is told, not the realm's direct writers",
      );
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        ['their-app'],
        'a reconnect offers the app the share holds',
      );

      let again = await connect(
        TEAMMATE,
        { kind: 'share', shareId: share.id },
        { reconnect: keyId },
      );
      assert.strictEqual(again.keyId, keyId, again.seen?.join('\n'));
      assert.deepEqual(
        await notices(refused.run),
        [],
        'the notice ends once the payer reconnects',
      );
      assert.strictEqual(
        (await call(TEAMMATE)).status,
        200,
        'the connection mints through the app the share holds',
      );
    });

    test("a share swapped to a broken app tells that app's owner, and then the payer to reconnect", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      let theirs = await anotherApp();
      await swapIntoShare(OWNER, share.id, theirs.id);
      await dbAdapter.execute(
        `UPDATE oauth_clients SET state = 'broken', broken_at = NOW() WHERE key_id = $1`,
        { bind: [theirs.id] },
      );

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(await notices(refused.run), [
        { kind: 'fix-client', recipients: [OWNER], clientKeyId: theirs.id },
      ]);
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        [],
        'a broken app offers no reconnect',
      );

      await replaceUserKeyValue(dbAdapter, keyring, {
        owner: OWNER,
        id: theirs.id,
        value: 'theirs',
        ticket: await ticket(OWNER, 'replace', { keyId: theirs.id }),
      });
      assert.deepEqual(
        await notices(refused.run),
        [
          {
            kind: 'reconnect',
            recipients: [TEAMMATE],
            keyId,
            cause: 'app-replaced',
          },
        ],
        'once the app works, the payer reconnects through the app',
      );
    });

    test("a share swapped to another app for the same service shows the payer's connection as needing a reconnect, offered only while the payer reads the realm", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      let theirs = await anotherApp();
      await swapIntoShare(OWNER, share.id, theirs.id);

      let listed = await request
        .get(`/_user-keys/${keyId}`)
        .set('Authorization', `Bearer ${createJWT(realm, TEAMMATE, [])}`);
      assert.strictEqual(listed.status, 200, listed.text);
      assert.strictEqual(
        listed.body.data.attributes.oauth.connection.status,
        'app-replaced',
        'the key page offers a reconnect, not an administrator',
      );

      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET read = false, write = false WHERE realm_url = $1 AND username = $2`,
        { bind: [realmURL.href, TEAMMATE] },
      );
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        [],
        "the share's app isn't offered to someone who no longer reads the realm",
      );
      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET read = true, write = true WHERE realm_url = $1 AND username = $2`,
        { bind: [realmURL.href, TEAMMATE] },
      );
      assert.deepEqual(await reconnectable(TEAMMATE, keyId), ['their-app']);
    });

    test("a share swapped to another service's app tells the payer to connect again, and refuses a reconnect through it", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      provider.clients.push({ clientId: 'elsewhere', clientSecret: 'other' });
      let elsewhere = await addOAuthClient(dbAdapter, keyring, {
        owner: OWNER,
        name: 'another service',
        value: 'other',
        oauth: clientSettings({
          clientId: 'elsewhere',
          authorizeUrl: 'https://other-service.example/authorize',
          tokenUrl: 'https://other-service.example/token',
          apiHosts: ['https://other-service.example/api/'],
        }),
        ticket: await ticket(OWNER, 'add'),
      });
      await swapIntoShare(OWNER, share.id, elsewhere.id);

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(await notices(refused.run), [
        {
          kind: 'connect-again',
          recipients: [TEAMMATE],
          keyId,
          cause: 'share-holds-no-app',
        },
      ]);
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        [],
        "another service's app isn't offered for a reconnect",
      );
      let moved = await connect(
        TEAMMATE,
        { kind: 'share', shareId: share.id },
        { reconnect: keyId },
      );
      assert.strictEqual(
        moved.started.status,
        409,
        "a reconnect keeps the connection's grants, so it never signs in to another service",
      );
    });

    test("a share swapped to an app for the same service whose API hosts don't cover the connection's grants tells the payer to connect again, and refuses a reconnect through it", async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      provider.clients.push({ clientId: 'their-app', clientSecret: 'theirs' });
      let narrower = await addOAuthClient(dbAdapter, keyring, {
        owner: OWNER,
        name: 'their app',
        value: 'theirs',
        oauth: clientSettings({
          clientId: 'their-app',
          apiHosts: [`${PROVIDER}/another-api/`],
        }),
        ticket: await ticket(OWNER, 'add'),
      });
      await swapIntoShare(OWNER, share.id, narrower.id);

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(await notices(refused.run), [
        {
          kind: 'connect-again',
          recipients: [TEAMMATE],
          keyId,
          cause: 'share-holds-no-app',
        },
      ]);
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        [],
        "an app that isn't good where the connection's grants send isn't offered for a reconnect",
      );
      let moved = await connect(
        TEAMMATE,
        { kind: 'share', shareId: share.id },
        { reconnect: keyId },
      );
      assert.strictEqual(
        moved.started.status,
        409,
        "a reconnect keeps the connection's grants, so it never signs in through an app those grants would send outside of",
      );
    });

    test("a share swapped to another app tells the realm's direct writers, not a payer who no longer reads the realm", async function (assert) {
      let { share } = await teammateThroughSharedClient();
      let theirs = await anotherApp();
      await swapIntoShare(OWNER, share.id, theirs.id);
      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.run.state, 'error', 'the run ended');

      await dbAdapter.execute(
        `UPDATE realm_user_permissions SET read = false, write = false WHERE realm_url = $1 AND username = $2`,
        { bind: [realmURL.href, TEAMMATE] },
      );
      assert.deepEqual(
        await notices(refused.run),
        [{ kind: 'fix-share', recipients: [OWNER], shareId: share.id }],
        "the payer can't sign in through the share, so its realm's direct writers are told",
      );
    });

    test('a share swapped to a key nobody signs in through tells the payer to connect through a client that exists', async function (assert) {
      let { share, keyId } = await teammateThroughSharedClient();
      let token = await addUserKey(dbAdapter, keyring, {
        owner: OWNER,
        name: 'team token',
        value: 'static-team-token-1',
        ticket: await ticket(OWNER, 'add'),
      });
      await swapIntoShare(OWNER, share.id, token.id);

      let refused = await call(TEAMMATE);
      assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(await notices(refused.run), [
        {
          kind: 'connect-again',
          recipients: [TEAMMATE],
          keyId,
          cause: 'share-holds-no-app',
        },
      ]);
      assert.deepEqual(
        await reconnectable(TEAMMATE, keyId),
        [],
        'the share offers no app to reconnect through',
      );
    });

    test('a token endpoint failing for now is asked again after a pause, and refuses only the call once the retries run out', async function (assert) {
      configureCredentialRetryDelays([0, 0]);
      await connectAndApprove();
      clock += 3600 * 1000;
      // Each fill asks three times; the second fill's second ask succeeds.
      provider.fail = [
        { status: 503 },
        { status: 503 },
        { error: 'temporarily_unavailable' },
        { status: 502 },
      ];
      let served = await call(OWNER);
      assert.strictEqual(served.status, 200, JSON.stringify(served.body));
      assert.strictEqual(refreshes(), 5);
      assert.strictEqual(served.run.state, 'running');
      assert.true(
        (await runLog(served.run.id)).some(
          (line) =>
            line.startsWith(
              'call-api: callApi me: refused (credential-rejected)',
            ) && line.endsWith('asking again in 0 s'),
        ),
        'the run log says it asked again',
      );

      clock += 3600 * 1000;
      provider.fail = Array.from({ length: 9 }, () => ({ status: 503 }));
      let refused = await call(OWNER);
      assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.errors[0].meta.reason, 'unavailable');
      assert.strictEqual(refreshes(), 14, 'three fills of three asks each');
      assert.strictEqual(
        refused.run.state,
        'running',
        'an unavailable token endpoint refuses the call, not the run',
      );
      assert.strictEqual(refused.run.credentialRefusal, null);
    });

    test("a vendor's 401 to a minted token is asked once more with the token minted then", async function (assert) {
      let { keyId } = await connectAndApprove();
      await allowInteractive();
      let plain = await call(OWNER);
      assert.strictEqual(plain.status, 200);
      let first = provider.apiCalls.length;
      provider.apiUnauthorized = 1;
      // Another process refreshes the connection while the call is out, and
      // the vendor revokes the token the call carried.
      provider.onApiUnauthorized = async () => {
        await dbAdapter.execute(
          `UPDATE oauth_connections SET generation = generation + 1 WHERE key_id = $1`,
          { bind: [keyId] },
        );
      };
      let served = await call(OWNER);
      assert.strictEqual(served.status, 200, JSON.stringify(served.body));
      let [revoked, fresh] = provider.apiCalls.slice(first);
      assert.strictEqual(provider.apiCalls.length, first + 2);
      assert.notStrictEqual(fresh.token, revoked.token, 'a fresh token');
      assert.strictEqual(refreshes(), 1, 'minted after the other refresh');
      assert.strictEqual(served.run.state, 'running');
      assert.strictEqual(
        served.run.callApiCalls,
        2,
        "each request the vendor is sent counts against the run's calls",
      );
      assert.true(
        served.run.callApiResponseBytes > plain.run.callApiResponseBytes,
        'and the bytes of both answers count',
      );
      let [uses] = await dbAdapter.execute(
        `SELECT SUM(count)::int AS n FROM key_uses WHERE run_id = $1`,
        { bind: [served.run.id] },
      );
      assert.strictEqual(uses.n, 2, 'each request is recorded as a use');

      provider.onApiUnauthorized = undefined;
      provider.apiUnauthorized = 2;
      let twice = await call(OWNER);
      assert.strictEqual(
        provider.apiCalls.length,
        first + 4,
        'asked once more, and only once',
      );
      assert.true(
        JSON.stringify(twice.body).includes('"status":401'),
        `the script reads the vendor's 401: ${JSON.stringify(twice.body)}`,
      );
      assert.strictEqual(twice.run.state, 'running', 'a 401 is the answer');

      provider.apiUnauthorized = 1;
      await callInteractive(OWNER);
      assert.strictEqual(
        provider.apiCalls.length,
        first + 5,
        'an interactive call is not asked again',
      );
      provider.apiUnauthorized = 0;
    });

    test("a vendor's 401 to a key shared into the realm ends the run, and tells the realm's direct writers until the key is replaced", async function (assert) {
      let key = await addUserKey(dbAdapter, keyring, {
        owner: OWNER,
        name: 'team token',
        value: 'static-team-token-1',
        ticket: await ticket(OWNER, 'add'),
      });
      let share = await shareKey(dbAdapter, {
        owner: OWNER,
        realm: realmURL.href,
        keyId: key.id,
        label: 'Team token',
        ticket: await ticket(OWNER, 'share', {
          keyId: key.id,
          realm: realmURL,
        }),
      });
      let approved = await approve(OWNER, key.id, 'team', {
        apiKey: { shareId: share.id },
      });
      assert.strictEqual(approved.status, 201, approved.text);
      let before = provider.apiCalls.length;
      provider.apiUnauthorized = 1;
      let refused = await call(TEAMMATE, 'team');
      assert.strictEqual(refused.status, 424, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.errors[0].code, 'credential-rejected');
      assert.strictEqual(
        provider.apiCalls.length,
        before + 1,
        'a stored key is not asked again',
      );
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(refused.run.credentialRefusal, {
        reason: 'rejected',
        subject: { kind: 'share', id: share.id },
      });
      assert.deepEqual(await notices(refused.run), [
        {
          kind: 'fix-share',
          recipients: [OWNER, TEAMMATE].sort(),
          shareId: share.id,
        },
      ]);

      await replaceUserKeyValue(dbAdapter, keyring, {
        owner: OWNER,
        id: key.id,
        value: 'static-team-token-2',
        ticket: await ticket(OWNER, 'replace', { keyId: key.id }),
      });
      assert.deepEqual(
        await notices(refused.run),
        [],
        'the notice ends once the key is replaced',
      );
    });

    test("a broken client_credentials client shared into the realm ends the run, and tells the client's owner", async function (assert) {
      let machine = await addClient(
        OWNER,
        { grantType: 'client_credentials', authorizeUrl: undefined },
        'machine',
      );
      let share = await shareKey(dbAdapter, {
        owner: OWNER,
        realm: realmURL.href,
        keyId: machine.id,
        label: 'Machine',
        ticket: await ticket(OWNER, 'share', {
          keyId: machine.id,
          realm: realmURL,
        }),
      });
      let approved = await approve(OWNER, machine.id, 'team', {
        apiKey: { shareId: share.id },
      });
      assert.strictEqual(approved.status, 201, approved.text);
      assert.strictEqual((await call(TEAMMATE, 'team')).status, 200);

      // What the vendor refusing the client's credentials leaves behind.
      await dbAdapter.execute(
        `UPDATE oauth_clients SET state = 'broken', broken_at = NOW() WHERE key_id = $1`,
        { bind: [machine.id] },
      );
      let refused = await call(TEAMMATE, 'team');
      assert.strictEqual(refused.body.errors[0].meta.reason, 'needs-admin');
      assert.strictEqual(refused.run.state, 'error', 'the run ended');
      assert.deepEqual(refused.run.credentialRefusal, {
        reason: 'needs-admin',
        subject: { kind: 'share', id: share.id },
      });
      assert.deepEqual(
        await notices(refused.run),
        [{ kind: 'fix-client', recipients: [OWNER], clientKeyId: machine.id }],
        "the client's owner is told, not the realm's writers",
      );
    });
  });
});
