import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomBytes } from 'crypto';
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher, QueueRunner } from '@cardstack/runtime-common';
import {
  closeServer,
  ensureMatrixAdminUser,
  insertUser,
  matrixRegistrationSecret,
  matrixURL,
  realmSecretSeed,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { testOAuthSecureOriginURL } from './helpers/oauth-provider.ts';
import {
  landOAuthFlow,
  OAUTH_TEST_ISSUER,
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  OAUTH_TEST_STATE,
  OAUTH_TEST_WEB_REDIRECT_URI,
  registerOAuthClient,
  startOAuthFlow,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { getMatrixAdminToken, registerUser } from '../synapse.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import {
  cancelConsentDecision,
  decideFlow,
  endUndecidedFlow,
  findConsentDecision,
  isFlowDecided,
  sha256Hex,
  takeConsentDecision,
  takeConsentTicket,
  type AuthorizationErrorRecord,
  type ConsentDecisionRecord,
} from '../lib/oauth-provider/objects.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { buildRegistry } from '../lib/oauth-provider/registry.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { oauthEvents } from './helpers/oauth-provider-events.ts';
import { BOXEL_CLI_CLIENT_ID } from '../lib/oauth-provider/pre-registered-clients.ts';
import type { RealmHttpServer as Server } from '../server.ts';

const serverURL = OAUTH_TEST_SERVER_URL;
const ISSUER = OAUTH_TEST_ISSUER;
const MCP = OAUTH_TEST_MCP;
const SECURE_ORIGIN = testOAuthSecureOriginURL.origin;
const LOOPBACK_REDIRECT_URI = 'http://127.0.0.1/callback';
// An error reference as the provider issues one.
const ERROR_REFERENCE = /^[A-Za-z0-9_-]{43}$/;
// An answer the page could have sent, and one it couldn't.
const ALLOW = { decision: 'allow', renew: true };
const UNREADABLE = { decision: 'maybe', renew: true };
const ADMIN = { matrixURL, adminUsername: 'admin', adminPassword: 'password' };

// What the registry says about `/mcp`, which the page must show whatever the
// client sent.
const MCP_ENTRY = buildRegistry(ISSUER).find(({ id }) => id === MCP)!;

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_oauth_consent');
}

// A Matrix account, with an email address when `email` is given.
async function matrixAccount({
  email,
  displayname,
}: { email?: string; displayname?: string } = {}): Promise<string> {
  let username = `consent-${randomBytes(6).toString('hex')}`;
  let { userId } = await registerUser({
    matrixURL,
    displayname: displayname ?? username,
    username,
    password: `pw-${randomBytes(12).toString('hex')}`,
    registrationSecret: matrixRegistrationSecret,
  });
  if (email) {
    let response = await fetch(
      new URL(
        `_synapse/admin/v2/users/${encodeURIComponent(userId)}`,
        matrixURL,
      ),
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${await getMatrixAdminToken(ADMIN)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          threepids: [{ medium: 'email', address: email }],
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`could not add the email: ${response.status}`);
    }
  }
  return userId;
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let db: PgAdapter;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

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
      server = await start({ dbAdapter, publisher, runner });
    },
    afterEach: async () => {
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  function register(options?: Parameters<typeof registerOAuthClient>[1]) {
    return registerOAuthClient(server!, options);
  }

  // Starts a flow the way an app does, and answers its interaction ID.
  function startFlow(
    clientId: string,
    options?: Parameters<typeof startOAuthFlow>[2],
  ) {
    return startOAuthFlow(supertest(server!), clientId, options);
  }

  interface Caller {
    authorization?: string;
    origin?: string;
    host?: string;
  }

  function details(
    uid: string,
    {
      authorization,
      origin = SECURE_ORIGIN,
      host = serverURL.host,
    }: Caller = {},
  ) {
    let request = supertest(server!)
      .get(`/_oauth-provider/consent/${uid}`)
      .set('Host', host)
      .set('Origin', origin);
    return authorization
      ? request.set('Authorization', authorization)
      : request;
  }

  function decide(
    uid: string,
    body: unknown,
    {
      authorization,
      origin = SECURE_ORIGIN,
      host = serverURL.host,
    }: Caller = {},
  ) {
    let request = supertest(server!)
      .post(`/_oauth-provider/consent/${uid}`)
      .set('Host', host)
      .set('Origin', origin)
      .set('Content-Type', 'application/json');
    if (authorization) {
      request = request.set('Authorization', authorization);
    }
    return request.send(JSON.stringify(body));
  }

  async function rawObjects(): Promise<string> {
    let rows = await db.execute(
      `SELECT kind, encode(id_hash, 'hex') AS id_hash, payload::text AS payload
         FROM oauth_provider_objects`,
    );
    return JSON.stringify(rows);
  }

  async function errorReferenceCount(): Promise<number> {
    let [row] = (await db.execute(
      `SELECT count(*)::int AS count FROM oauth_provider_objects
         WHERE kind = 'ErrorReference'`,
    )) as { count: number }[];
    return row.count;
  }

  function errorDetails(reference: string) {
    return supertest(server!)
      .get(`/_oauth-provider/error/${reference}`)
      .set('Host', serverURL.host)
      .set('Origin', SECURE_ORIGIN);
  }

  // Where the browser is sent when it asks to cancel a flow, as the
  // authorize page does at sign-in.
  async function cancelled(
    browser: ReturnType<typeof supertest.agent>,
    uid: string,
  ) {
    let response = await browser
      .get(`/_oauth-provider/interaction/${uid}/finish?cancel=1`)
      .set('Host', serverURL.host);
    return response.headers.location as string | undefined;
  }

  async function lifetimeOf(kind: string): Promise<number> {
    let [row] = (await db.execute(
      `SELECT extract(epoch FROM expires_at - created_at)::float AS lifetime
         FROM oauth_provider_objects WHERE kind = $1`,
      { bind: [kind] },
    )) as { lifetime: number }[];
    return row.lifetime;
  }

  module('who may ask', function () {
    test('a request without a secure window session is refused, and decides nothing', async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let appSession = `Bearer ${createRealmServerJWT(
        { user, sessionRoom: 'test-session' },
        realmSecretSeed,
      )}`;
      let cliSession = await secureSessionAuth(db, user, { client: 'cli' });
      let windowSession = await secureSessionAuth(db, user);
      let refusals: [
        string,
        { authorization?: string; origin?: string },
        number,
      ][] = [
        ['no session', {}, 401],
        ['the app session', { authorization: appSession }, 401],
        ['a CLI secure session', { authorization: cliSession }, 401],
        [
          'a secure window session from another origin',
          { authorization: windowSession, origin: 'https://app.boxel.test' },
          403,
        ],
        [
          'a secure window session with no origin',
          { authorization: windowSession, origin: '' },
          403,
        ],
      ];
      for (let [name, caller, status] of refusals) {
        let read = await details(uid, caller);
        assert.strictEqual(read.status, status, `details: ${name}`);
        assert.strictEqual(read.headers['cache-control'], 'no-store');
        let decided = await decide(
          uid,
          { decision: 'allow', renew: true },
          caller,
        );
        assert.strictEqual(decided.status, status, `decision: ${name}`);
        assert.notOk(decided.body.ticket, `no ticket: ${name}`);
        let unreadable = await decide(uid, UNREADABLE, caller);
        assert.strictEqual(
          unreadable.status,
          status,
          `unreadable decision: ${name}`,
        );
        assert.notOk(unreadable.body.reference, `no reference: ${name}`);
      }
      assert.strictEqual(
        await findConsentDecision(db, uid),
        undefined,
        'no decision was recorded',
      );
      assert.strictEqual(
        await errorReferenceCount(),
        0,
        'nobody it refused ended the flow',
      );
      let allowed = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: windowSession },
      );
      assert.strictEqual(
        allowed.status,
        201,
        'the secure window session can still decide the flow',
      );
    });

    test('a secure window session whose row has ended is refused', async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let session = await secureSessionAuth(db, user);
      await db.execute(
        `UPDATE secure_sessions SET expires_at = now() - interval '1 second'
           WHERE user_id = $1`,
        { bind: [user] },
      );
      let read = await details(uid, { authorization: session });
      assert.strictEqual(read.status, 401);
      assert.deepEqual(read.body, { error: 'signed-out' });
    });

    test("a secure window session is refused once its user's sessions are revoked", async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let session = await secureSessionAuth(db, user);
      await revokeUserSessions(db, user);
      // A token minted in the same second as the revocation survives it, so
      // the revocation is placed a second later to cover this one.
      await db.execute(
        `UPDATE users SET sessions_revoked_at = sessions_revoked_at + 1
           WHERE matrix_user_id = $1`,
        { bind: [user] },
      );
      let [{ live }] = (await db.execute(
        `SELECT count(*)::int AS live FROM secure_sessions
           WHERE user_id = $1 AND expires_at > now()`,
        { bind: [user] },
      )) as { live: number }[];
      assert.strictEqual(live, 1, "precondition: the session's row is live");

      let read = await details(uid, { authorization: session });
      assert.strictEqual(read.status, 401);
      assert.deepEqual(read.body, { error: 'signed-out' });
      let decided = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(decided.status, 401);
      assert.strictEqual(await findConsentDecision(db, uid), undefined);
    });

    test("the routes answer only on the issuer's host", async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let session = await secureSessionAuth(db, user);
      let caller = { authorization: session, host: 'published.example.test' };
      let read = await details(uid, caller);
      assert.strictEqual(read.status, 404);
      assert.strictEqual(read.body.app, undefined, 'no consent details');
      let decided = await decide(
        uid,
        { decision: 'allow', renew: true },
        caller,
      );
      assert.strictEqual(decided.status, 404);
      assert.strictEqual(decided.body.ticket, undefined, 'no ticket');
      assert.strictEqual(await findConsentDecision(db, uid), undefined);
    });
  });

  module('details', function () {
    test("they carry the registry's text and the account, whatever the client sent", async function (assert) {
      let user = await matrixAccount({ email: 'consent-reader@example.test' });
      let clientId = await register({
        clientName: 'Boxel (official) — read-only, nothing else',
      });
      let uid = await startFlow(clientId, { scope: 'boxel:read boxel:write' });
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      assert.deepEqual(response.body, {
        app: {
          kind: 'dynamic',
          shown: 'example.co.uk',
          verified: false,
          claimedName: 'Boxel (official) — read-only, nothing else',
        },
        outsideApp: true,
        resources: [
          {
            id: MCP,
            name: MCP_ENTRY.name,
            description: MCP_ENTRY.description,
            coverage: MCP_ENTRY.coverage,
            scopes: MCP_ENTRY.scopes.map(
              ({ name, description, label, caution }) => ({
                name,
                description,
                label,
                caution,
              }),
            ),
          },
        ],
        account: { email: 'consent-reader@example.test' },
        renewalOffered: true,
      });
      assert.true(
        response.body.resources[0].scopes.some(
          ({ caution }: { caution: boolean }) => caution,
        ),
        'precondition: a scope is marked as a caution',
      );
      assert.deepEqual(
        response.body.resources[0].scopes.map(
          ({ description }: { description: string }) => description,
        ),
        [
          'See the cards and files in your workspaces.',
          "Create, change and delete cards and files, upload files, create workspaces, and run actions cards offer. It can also change who can open a workspace, including letting in people who aren't signed in.",
        ],
        "the /mcp scopes' consent sentences",
      );
    });

    test('only the scopes asked for are described', async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register(), { scope: 'boxel:read' });
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.deepEqual(
        response.body.resources[0].scopes.map(
          ({ name }: { name: string }) => name,
        ),
        ['boxel:read'],
      );
    });

    test('a loopback redirect is named as an app on this computer', async function (assert) {
      let user = await matrixAccount();
      let clientId = await register({ redirectUri: LOOPBACK_REDIRECT_URI });
      let uid = await startFlow(clientId, {
        redirectUri: LOOPBACK_REDIRECT_URI,
      });
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(response.body.app, {
        kind: 'dynamic',
        shown: 'an app on this computer',
        verified: false,
        claimedName: 'Test App',
        standIn: 'loopback',
      });
    });

    test("boxel-cli is named as Boxel's own app on this computer, with its confirmation code", async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(BOXEL_CLI_CLIENT_ID, {
        redirectUri: 'http://127.0.0.1:51234/callback',
        confirmationCode: 'WDJB-MJHT',
      });
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(response.body.app, {
        kind: 'pre-registered',
        shown: 'Boxel CLI',
        verified: true,
        place: 'this-computer',
      });
      assert.false(response.body.outsideApp, "it is Boxel's own app");
      assert.true(response.body.renewalOffered);
      assert.strictEqual(response.body.confirmationCode, 'WDJB-MJHT');
    });

    test("boxel:sign-in-as-you carries a caution and the registry's text", async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(BOXEL_CLI_CLIENT_ID, {
        redirectUri: 'http://127.0.0.1:51234/callback',
        confirmationCode: 'WDJB-MJHT',
        resources: [ISSUER],
        scope: 'boxel:read boxel:write boxel:sign-in-as-you',
      });
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.strictEqual(response.status, 200, response.text);
      let entry = buildRegistry(ISSUER).find(({ id }) => id === ISSUER)!;
      let expected = entry.scopes.find(
        ({ name }) => name === 'boxel:sign-in-as-you',
      )!;
      let shown = response.body.resources[0].scopes.find(
        ({ name }: { name: string }) => name === 'boxel:sign-in-as-you',
      );
      assert.deepEqual(shown, {
        name: expected.name,
        description: expected.description,
        label: expected.label,
        caution: true,
      });
    });

    test('a client that sends no confirmation code has none in its details', async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.false('confirmationCode' in response.body);
    });

    test('an account without an email address is named by its display name', async function (assert) {
      let user = await matrixAccount({ displayname: 'Consent Reader' });
      let uid = await startFlow(await register());
      let response = await details(uid, {
        authorization: await secureSessionAuth(db, user),
      });
      assert.deepEqual(response.body.account, {
        displayName: 'Consent Reader',
      });
    });

    test('renewal is offered only to a client that may use the refresh grant', async function (assert) {
      let user = await matrixAccount();
      let session = await secureSessionAuth(db, user);
      let uid = await startFlow(
        await register({ grantTypes: ['authorization_code'] }),
      );
      let response = await details(uid, { authorization: session });
      assert.strictEqual(response.status, 200, response.text);
      assert.false(response.body.renewalOffered);

      let decided = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(decided.status, 201);
      assert.false(
        (await findConsentDecision(db, uid))!.renew,
        'a renewal the page could not offer is not recorded',
      );
    });

    test('an unknown or expired interaction has no details', async function (assert) {
      let user = await matrixAccount();
      let session = await secureSessionAuth(db, user);
      let unknown = await details(randomBytes(32).toString('base64url'), {
        authorization: session,
      });
      assert.strictEqual(unknown.status, 404);
      assert.deepEqual(unknown.body, { error: 'expired' });

      let uid = await startFlow(await register());
      await db.execute(
        `UPDATE oauth_provider_objects
           SET expires_at = now() - interval '1 second'
           WHERE kind = 'Interaction'`,
      );
      let expired = await details(uid, { authorization: session });
      assert.strictEqual(expired.status, 404);
      let decided = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(decided.status, 404);
      assert.strictEqual(await findConsentDecision(db, uid), undefined);
    });
  });

  module('after the secure session changes user', function () {
    test('the next flow in the same browser shows consent for the new user, and gets their code', async function (assert) {
      let accounts = await Promise.all(
        ['first', 'second'].map(async (which) => {
          let email = `${which}-${randomBytes(4).toString('hex')}@example.test`;
          let matrixId = await matrixAccount({ email });
          let { id } = await insertUser(db, matrixId, `cus_${matrixId}`, null);
          return {
            email,
            id,
            session: await secureSessionAuth(db, matrixId),
          };
        }),
      );
      let clientId = await register();
      let browser = supertest.agent(server!);

      for (let { email, session } of accounts) {
        let uid = await startOAuthFlow(browser, clientId);
        let shown = await details(uid, { authorization: session });
        assert.strictEqual(shown.status, 200, shown.text);
        assert.deepEqual(
          shown.body.account,
          { email },
          `consent names the signed-in user: ${email}`,
        );
        let decided = await decide(uid, ALLOW, { authorization: session });
        assert.strictEqual(decided.status, 201, decided.text);
        let landed = await landOAuthFlow(browser, uid, decided.body.ticket);
        assert.ok(landed.searchParams.get('code'), `a code: ${email}`);
        assert.notOk(
          landed.href.includes('end_session'),
          "never the library's logout confirmation",
        );
      }
      let codes = (await db.execute(
        `SELECT payload->>'accountId' AS account FROM oauth_provider_objects
           WHERE kind = 'AuthorizationCode' ORDER BY created_at`,
      )) as { account: string }[];
      assert.deepEqual(
        codes.map(({ account }) => account),
        accounts.map(({ id }) => id),
        "the second code is the new user's, never the first's",
      );
    });
  });

  module('decision', function () {
    test('Allow records the decision with the user and answers a ticket', async function (assert) {
      let user = await matrixAccount();
      let clientId = await register();
      let uid = await startFlow(clientId, { scope: 'boxel:read boxel:write' });
      let response = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: await secureSessionAuth(db, user) },
      );
      assert.strictEqual(response.status, 201, response.text);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      let { ticket } = response.body;
      assert.strictEqual(typeof ticket, 'string');
      assert.deepEqual(await findConsentDecision(db, uid), {
        user,
        allowed: true,
        renew: true,
        clientId,
        scopes: { [MCP]: ['boxel:read', 'boxel:write'] },
      });
      assert.deepEqual(
        await takeConsentTicket(db, ticket),
        { interaction: sha256Hex(uid) },
        'the ticket names its flow',
      );
      assert.strictEqual(
        await takeConsentTicket(db, ticket),
        undefined,
        'a ticket is taken once',
      );
    });

    test('Deny records a decision that renews nothing', async function (assert) {
      let user = await matrixAccount();
      let uid = await startFlow(await register());
      let response = await decide(
        uid,
        { decision: 'deny', renew: true },
        { authorization: await secureSessionAuth(db, user) },
      );
      assert.strictEqual(response.status, 201, response.text);
      let decision = await findConsentDecision(db, uid);
      assert.false(decision!.allowed);
      assert.false(decision!.renew);
    });

    test('a decision is an event naming its client and user by pseudonym', async function (assert) {
      let user = await matrixAccount();
      // A user who consents has an account row, which names them in events.
      let [{ id }] = (await db.execute(
        `INSERT INTO users (matrix_user_id) VALUES ($1) RETURNING id`,
        { bind: [user] },
      )) as { id: string }[];
      let clientId = await register();
      let uid = await startFlow(clientId);
      let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
        let response = await decide(
          uid,
          { decision: 'deny', renew: false },
          { authorization: await secureSessionAuth(db, user) },
        );
        assert.strictEqual(response.status, 201, response.text);
      });
      let [decided] = oauthEvents(lines).filter(
        ({ event }) => event === 'consent',
      );
      assert.deepEqual(
        {
          outcome: decided?.outcome,
          client: decided?.client,
          user: decided?.user,
          renew: decided?.renew,
        },
        {
          outcome: 'denied',
          client: clientId,
          user: pseudonym(id),
          renew: false,
        },
      );
      let logged = lines.map(({ message }) => message).join('\n');
      assert.false(logged.includes(user), 'no Matrix ID is logged');
    });

    test('a flow is decided once', async function (assert) {
      let user = await matrixAccount();
      let session = await secureSessionAuth(db, user);
      let uid = await startFlow(await register());
      let first = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(first.status, 201);
      let second = await decide(
        uid,
        { decision: 'deny', renew: false },
        { authorization: session },
      );
      assert.strictEqual(second.status, 409);
      assert.deepEqual(second.body, { error: 'decided' });
      assert.true(
        (await findConsentDecision(db, uid))!.allowed,
        'the first decision stands',
      );
      let read = await details(uid, { authorization: session });
      assert.strictEqual(read.status, 409, 'a decided flow shows no consent');
      assert.deepEqual(read.body, { error: 'decided' });

      let other = await secureSessionAuth(db, await matrixAccount());
      let byAnother = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: other },
      );
      assert.strictEqual(
        byAnother.status,
        409,
        'another user cannot decide it either',
      );
    });

    test('the same decision sent again by the same user answers a new ticket', async function (assert) {
      let user = await matrixAccount();
      let session = await secureSessionAuth(db, user);
      let uid = await startFlow(await register());
      let body = { decision: 'allow', renew: true };
      let first = await decide(uid, body, { authorization: session });
      assert.strictEqual(first.status, 201, first.text);
      let again = await decide(uid, body, { authorization: session });
      assert.strictEqual(again.status, 201, again.text);
      assert.strictEqual(typeof again.body.ticket, 'string');
      assert.notStrictEqual(
        again.body.ticket,
        first.body.ticket,
        'each ticket is a new value',
      );
      assert.deepEqual(
        await takeConsentTicket(db, again.body.ticket),
        { interaction: sha256Hex(uid) },
        'the new ticket names the same flow',
      );

      let changed = await decide(
        uid,
        { decision: 'allow', renew: false },
        { authorization: session },
      );
      assert.strictEqual(changed.status, 409, 'a changed decision is refused');
      assert.true(
        (await findConsentDecision(db, uid))!.renew,
        'the first decision stands',
      );
    });

    test('a decision whose ticket cannot be stored leaves the flow undecided', async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let uid = await startFlow(await register());
      await db.execute(`
        CREATE FUNCTION refuse_consent_ticket() RETURNS trigger AS $$
        BEGIN
          IF NEW.kind = 'ConsentTicket' THEN
            RAISE EXCEPTION 'no tickets in this test';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql
      `);
      await db.execute(`
        CREATE TRIGGER refuse_consent_ticket
          BEFORE INSERT ON oauth_provider_objects
          FOR EACH ROW EXECUTE FUNCTION refuse_consent_ticket()
      `);
      try {
        let failed = await decide(
          uid,
          { decision: 'allow', renew: true },
          { authorization: session },
        );
        assert.strictEqual(failed.status, 500);
        assert.strictEqual(
          await findConsentDecision(db, uid),
          undefined,
          'no decision is left without its ticket',
        );
      } finally {
        await db.execute(
          `DROP TRIGGER refuse_consent_ticket ON oauth_provider_objects`,
        );
        await db.execute(`DROP FUNCTION refuse_consent_ticket()`);
      }
      let retried = await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(retried.status, 201, 'the flow can be decided again');
      assert.strictEqual(typeof retried.body.ticket, 'string');
    });

    test('a decision that is not one is refused, and ends its flow', async function (assert) {
      let user = await matrixAccount();
      let session = await secureSessionAuth(db, user);
      let clientId = await register();
      for (let body of [
        {},
        { decision: 'allow' },
        { decision: 'maybe', renew: true },
        { decision: 'allow', renew: 'yes' },
        ['allow'],
        { decision: 'allow', renew: true, padding: 'x'.repeat(2000) },
      ]) {
        let label = JSON.stringify(body).slice(0, 60);
        let uid = await startFlow(clientId);
        let response = await decide(uid, body, { authorization: session });
        assert.strictEqual(response.status, 400, `refused: ${label}`);
        assert.strictEqual(response.body.error, 'bad-request', label);
        assert.true(
          ERROR_REFERENCE.test(response.body.reference),
          `answers an error reference: ${label}`,
        );
        let again = await decide(uid, ALLOW, { authorization: session });
        assert.strictEqual(again.status, 404, `the flow is gone: ${label}`);
      }
    });

    test("an answer that can't be read ends the flow, with an error that returns to the app", async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let browser = supertest.agent(server!);
      let uid = await startOAuthFlow(browser, await register());
      let response = await decide(uid, UNREADABLE, { authorization: session });
      assert.strictEqual(response.status, 400, response.text);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      let { reference } = response.body;

      let read = await details(uid, { authorization: session });
      assert.strictEqual(read.status, 404, 'the flow shows no consent');
      let decided = await decide(uid, ALLOW, { authorization: session });
      assert.strictEqual(decided.status, 404, 'and takes no decision');
      assert.true(
        (await cancelled(browser, uid))?.endsWith('authorize?error=expired'),
        'and the browser that started it can no longer finish it',
      );

      let error = await errorDetails(reference);
      assert.strictEqual(error.status, 200, error.text);
      assert.strictEqual(error.body.error, 'server_error');
      assert.strictEqual(error.body.reason, 'unreadable-decision');
      assert.true(error.body.returnOffered, '"Return" is offered');
      assert.ok(error.body.app?.shown, 'the app is named');

      let returned = await supertest(server!)
        .get(`/_oauth-provider/error/${reference}/return`)
        .set('Host', serverURL.host);
      assert.strictEqual(returned.status, 303);
      let landed = new URL(returned.headers.location);
      assert.strictEqual(
        `${landed.origin}${landed.pathname}`,
        OAUTH_TEST_WEB_REDIRECT_URI,
        'the app is told at its redirect URI',
      );
      assert.deepEqual(Object.fromEntries(landed.searchParams), {
        error: 'server_error',
        state: OAUTH_TEST_STATE,
        iss: ISSUER,
      });
    });

    test("an answer that can't be read leaves a decided flow to the window that decided it", async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let browser = supertest.agent(server!);
      let uid = await startOAuthFlow(browser, await register());
      // Deny finishes without the user's row in `users`, which this
      // module's accounts don't have.
      let { ticket } = (
        await decide(
          uid,
          { decision: 'deny', renew: false },
          { authorization: session },
        )
      ).body;
      let response = await decide(uid, UNREADABLE, { authorization: session });
      assert.strictEqual(response.status, 409);
      assert.deepEqual(response.body, { error: 'decided' });
      assert.strictEqual(await errorReferenceCount(), 0, 'no error is stored');
      let landed = await landOAuthFlow(browser, uid, ticket);
      assert.strictEqual(
        landed.searchParams.get('error'),
        'access_denied',
        'the flow still finishes with its decision',
      );
    });

    test("an answer that can't be read leaves the flow open when its error can't be stored", async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let uid = await startFlow(await register());
      await db.execute(`
        CREATE FUNCTION refuse_error_reference() RETURNS trigger AS $$
        BEGIN
          IF NEW.kind = 'ErrorReference' THEN
            RAISE EXCEPTION 'no error references in this test';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql
      `);
      await db.execute(`
        CREATE TRIGGER refuse_error_reference
          BEFORE INSERT ON oauth_provider_objects
          FOR EACH ROW EXECUTE FUNCTION refuse_error_reference()
      `);
      try {
        let failed = await decide(uid, UNREADABLE, { authorization: session });
        assert.strictEqual(failed.status, 500);
      } finally {
        await db.execute(
          `DROP TRIGGER refuse_error_reference ON oauth_provider_objects`,
        );
        await db.execute(`DROP FUNCTION refuse_error_reference()`);
      }
      let read = await details(uid, { authorization: session });
      assert.strictEqual(read.status, 200, 'the flow is not ended');
      let decided = await decide(uid, ALLOW, { authorization: session });
      assert.strictEqual(decided.status, 201, 'and can still be decided');
    });

    test("an answer that can't be read for a flow that is gone stores nothing", async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let uid = await startFlow(await register());
      await db.execute(
        `UPDATE oauth_provider_objects
           SET expires_at = now() - interval '1 second'
           WHERE kind = 'Interaction'`,
      );
      let response = await decide(uid, UNREADABLE, { authorization: session });
      assert.strictEqual(response.status, 404);
      assert.deepEqual(response.body, { error: 'expired' });
      assert.strictEqual(await errorReferenceCount(), 0);
    });

    test('the ticket lives a minute, and never past its interaction', async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let uid = await startFlow(await register());
      await decide(
        uid,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      let lifetime = await lifetimeOf('ConsentTicket');
      assert.true(lifetime > 58, `a ticket lives a minute (${lifetime})`);
      assert.true(lifetime <= 60, `and no longer (${lifetime})`);

      // A flow with 20 seconds left.
      let late = await startFlow(await register());
      await db.execute(
        `UPDATE oauth_provider_objects
           SET payload = jsonb_set(payload, '{exp}',
             to_jsonb(extract(epoch FROM now())::int + 20))
           WHERE kind = 'Interaction' AND id_hash = decode($1, 'hex')`,
        { bind: [sha256Hex(late)] },
      );
      await db.execute(
        `DELETE FROM oauth_provider_objects WHERE kind = 'ConsentTicket'`,
      );
      let response = await decide(
        late,
        { decision: 'allow', renew: true },
        { authorization: session },
      );
      assert.strictEqual(response.status, 201, response.text);
      assert.true(
        (await lifetimeOf('ConsentTicket')) <= 21,
        'the ticket ends with its interaction',
      );
    });

    test('an expired ticket is gone', async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let uid = await startFlow(await register());
      let { ticket } = (
        await decide(
          uid,
          { decision: 'allow', renew: true },
          { authorization: session },
        )
      ).body;
      await db.execute(
        `UPDATE oauth_provider_objects
           SET expires_at = now() - interval '1 second'
           WHERE kind = 'ConsentTicket'`,
      );
      assert.strictEqual(await takeConsentTicket(db, ticket), undefined);
    });
  });

  module('closing a flow', function () {
    const RECORD: ConsentDecisionRecord = {
      user: '@closing-flow:localhost',
      allowed: true,
      renew: false,
      clientId: 'closing-flow-client',
      scopes: { [MCP]: ['boxel:read'] },
    };
    const ERROR: AuthorizationErrorRecord = {
      error: 'server_error',
      reason: 'unreadable-decision',
    };
    const LIFETIMES = { decisionExpiresIn: 600, ticketExpiresIn: 60 };

    function flowId() {
      return randomBytes(16).toString('base64url');
    }

    test('an ended flow can never be decided, and ends once', async function (assert) {
      let uid = flowId();
      assert.ok(
        await endUndecidedFlow(db, uid, 600, ERROR),
        'an undecided flow ends, answering its error reference',
      );
      assert.strictEqual(
        await decideFlow(db, uid, RECORD, LIFETIMES),
        undefined,
        'no decision is recorded after it',
      );
      assert.strictEqual(await findConsentDecision(db, uid), undefined);
      assert.strictEqual(await takeConsentDecision(db, uid), undefined);
      assert.true(await isFlowDecided(db, uid), 'it shows no consent');
      assert.strictEqual(
        await endUndecidedFlow(db, uid, 600, ERROR),
        undefined,
        'it ends once',
      );
      assert.strictEqual(await errorReferenceCount(), 1, 'with one error');
    });

    test('a decided, finishing or cancelled flow is never ended', async function (assert) {
      let decided = flowId();
      assert.ok(await decideFlow(db, decided, RECORD, LIFETIMES));
      assert.strictEqual(
        await endUndecidedFlow(db, decided, 600, ERROR),
        undefined,
        'a decided flow is left to the window that decided it',
      );
      assert.deepEqual(
        await findConsentDecision(db, decided),
        RECORD,
        'whose decision stands',
      );

      let finishing = flowId();
      await decideFlow(db, finishing, RECORD, LIFETIMES);
      let taken = await takeConsentDecision(db, finishing);
      assert.strictEqual(
        taken?.clientId,
        RECORD.clientId,
        'the finish takes it',
      );
      assert.strictEqual(
        await endUndecidedFlow(db, finishing, 600, ERROR),
        undefined,
        'a flow whose decision was taken is never ended',
      );
      assert.strictEqual(
        await takeConsentDecision(db, finishing),
        undefined,
        'a decision is taken once',
      );
      assert.strictEqual(
        await decideFlow(db, finishing, RECORD, LIFETIMES),
        undefined,
        'and the flow is never decided again',
      );
      assert.true(await isFlowDecided(db, finishing), 'it shows no consent');

      let cancelled = flowId();
      await cancelConsentDecision(db, cancelled, 600);
      assert.strictEqual(
        await endUndecidedFlow(db, cancelled, 600, ERROR),
        undefined,
        'a cancelled flow is never ended',
      );
      assert.strictEqual(
        await decideFlow(db, cancelled, RECORD, LIFETIMES),
        undefined,
        'nor decided',
      );
      assert.strictEqual(
        await errorReferenceCount(),
        0,
        'and no error is stored',
      );
    });
  });

  module('secrets', function () {
    test('no ticket or interaction ID is stored readable, logged or sent to Sentry', async function (assert) {
      let user = await matrixAccount({ email: 'consent-secret@example.test' });
      let session = await secureSessionAuth(db, user);
      let clientName = 'Consent Secret Marker App 3f9d';
      let clientId = await register({ clientName });
      let uid = '';
      let ticket = '';
      let telemetry = await telemetryDuring(async () => {
        uid = await startFlow(clientId);
        await details(uid, { authorization: session });
        ticket = (
          await decide(
            uid,
            { decision: 'allow', renew: true },
            { authorization: session },
          )
        ).body.ticket;
      });
      assert.true(
        telemetry.logs.includes('/_oauth-provider/consent/:uid'),
        'the request log names the consent route by its label',
      );
      assert.true(
        telemetry.logs.includes('consent shown'),
        'consents shown are logged',
      );
      assert.true(
        telemetry.logs.includes('consent allowed'),
        'consents allowed are logged',
      );
      assert.true(
        telemetry.logs.includes(clientId),
        'precondition: the consent log lines name the client',
      );
      assertNoSecrets(assert, telemetry, {
        'interaction ID': uid,
        ticket,
        email: 'consent-secret@example.test',
        "client's self-chosen name": clientName,
      });
      let stored = await rawObjects();
      assert.true(
        stored.includes('ConsentDecision'),
        'precondition: the decision is stored',
      );
      assert.true(
        stored.includes('ConsentTicket'),
        'precondition: the ticket is stored',
      );
      assert.false(stored.includes(uid), 'no row holds the interaction ID');
      assert.false(stored.includes(ticket), 'no row holds the ticket');
    });

    test("an ended flow's error reference is not stored readable, logged or sent to Sentry", async function (assert) {
      let session = await secureSessionAuth(db, await matrixAccount());
      let clientId = await register();
      let uid = '';
      let reference = '';
      let telemetry = await telemetryDuring(async () => {
        uid = await startFlow(clientId);
        reference = (await decide(uid, UNREADABLE, { authorization: session }))
          .body.reference;
      });
      assert.true(
        telemetry.logs.includes(
          `consent refused: unreadable decision, flow ended: client ${clientId}`,
        ),
        'the ended flow is logged, naming its client',
      );
      assertNoSecrets(assert, telemetry, {
        'interaction ID': uid,
        'error reference': reference,
      });
      let stored = await rawObjects();
      assert.true(
        stored.includes('ErrorReference'),
        'precondition: the error is stored',
      );
      assert.false(stored.includes(uid), 'no row holds the interaction ID');
      assert.false(stored.includes(reference), 'no row holds the reference');
    });
  });
});
