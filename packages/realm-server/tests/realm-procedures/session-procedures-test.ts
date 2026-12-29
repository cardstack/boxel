import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import {
  diagnosticSessionSecret,
  getOrCreateUser,
  insertPermissions,
  param,
  query,
  upsertSessionRoom,
  type Prerenderer,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import type { CreateOAuthTabAuth } from '@cardstack/runtime-common/oauth-tab-token';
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
  ServiceRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { Target } from '../../realm-procedures/clearance.ts';
import type { PgAdapter } from '@cardstack/postgres';
import { execute } from '../../realm-procedures/server.ts';
import type { ServerProcedure } from '../../realm-procedures/procedure.ts';
import type { RealmServerDeps } from '../../realm-procedures/server.ts';
import { requesterFromOAuthCaller } from '../../realm-procedures/requester.ts';
import {
  mintRealmSessions,
  mintRealmSessionsDescriptor,
} from '../../realm-procedures/procedures/mint-realm-sessions.ts';
import {
  runCommand,
  runCommandDescriptor,
  type RunCommandInput,
} from '../../realm-procedures/procedures/run-command.ts';
import {
  createServerSession,
  createServerSessionDescriptor,
  type CreateServerSessionInput,
} from '../../realm-procedures/procedures/create-server-session.ts';
import {
  mintDelegatedSession,
  mintDelegatedSessionDescriptor,
} from '../../realm-procedures/procedures/mint-delegated-session.ts';
import {
  mintDiagnosticSessions,
  mintDiagnosticSessionsDescriptor,
} from '../../realm-procedures/procedures/mint-diagnostic-sessions.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { realmSecretSeed, setupDB } from '../helpers/index.ts';
import { clearedDepsFor, realmsOf } from '../helpers/workspace-list.ts';

// ============================================================================
// The sessions and commands routes' procedures, run through `execute` as
// every caller runs them: Clear, then the work. No server is mounted and no
// request is sent; what a procedure would ask of the homeserver or the
// prerenderer is a stand-in that records what it was asked.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;
const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

function sessionOf(user: string): UserRequester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
  };
}

function oauthCallerOf(user: string, scopes: string[]): UserRequester {
  return requesterFromOAuthCaller(
    {
      user,
      userId: 'unused',
      grantId: 'grant-1',
      clientId: 'boxel-cli',
      scopes,
      grantCreatedAt: ISSUED_AT,
    },
    BOXEL_API,
  );
}

function newUser(name: string) {
  return `@${name}-${uuidv4()}:localhost`;
}

// The outcome of a call, as `execute` answers it: the result, or the refusal.
async function outcomeOf<I, O>(
  procedure: ServerProcedure<I, O, any, any>,
  host: object,
  requester: Requester,
  input: I,
  target: Target = { kind: 'caller' },
): Promise<O | Refusal> {
  let executed = await execute(
    host as any,
    procedure,
    {
      requester,
      target,
      input: async () => input,
      transport: 'http',
    },
    noLimits,
  );
  return isRefusal(executed) ? executed : executed.result;
}

function claimsOf(token: string) {
  return jwt.decode(token) as Record<string, any>;
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  async function register(url: string, createdAt: string) {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, created_at) VALUES (`,
      param(url),
      `, 'source',`,
      param(`disk-${uuidv4()}`),
      `, 'someone',`,
      param(createdAt),
      `)`,
    ]);
  }

  module('mintRealmSessions', function () {
    // What the route hands the procedure, with a homeserver nothing is asked
    // of: each user under test has a session room already.
    function host() {
      return {
        ...clearedDepsFor(db, SERVER),
        matrixClient: {
          login: async () => {
            throw new Error('the homeserver is not asked');
          },
        } as unknown as MatrixClient,
        realmSecretSeed,
        realmsRootPath: '/nonexistent',
        reconciler: {
          mounted: new Map(),
          knownByUrl: new Map(),
        } as unknown as RealmServerDeps['reconciler'],
      };
    }

    test('the descriptor asks a user at read, about nothing but the caller, and refuses the connector', function (assert) {
      assert.deepEqual(
        { ...mintRealmSessionsDescriptor },
        {
          name: 'mintRealmSessions',
          level: 'read',
          target: 'caller',
          posture: { callers: 'user', refusesConnector: true },
        },
      );
    });

    test('mints a session for each registered realm the user may reach, newest first, with their permissions there', async function (assert) {
      let user = newUser('mint');
      await getOrCreateUser(db, user);
      await upsertSessionRoom(db, user, '!room:localhost');
      let { realm, grant } = realmsOf(db, `${SERVER}mint-${uuidv4()}`);
      await grant('older', { [user]: ['read', 'write'] });
      await register(realm('older'), '2026-01-01');
      await grant('newer', { [user]: ['read'] });
      await register(realm('newer'), '2026-06-01');
      await grant('public', { '*': ['read'] });
      await register(realm('public'), '2026-03-01');
      // Permissions for a realm the server doesn't hold mint nothing.
      await grant('unregistered', { [user]: ['read'] });

      let withPublic = await outcomeOf(
        mintRealmSessions,
        host(),
        sessionOf(user),
        { includePublicRealms: true },
      );
      if (isRefusal(withPublic)) {
        throw new Error(`refused: ${withPublic.message}`);
      }
      assert.deepEqual(
        Object.keys(withPublic),
        [realm('newer'), realm('public'), realm('older')],
        'every registered realm the user reaches, newest-created first',
      );
      let older = claimsOf(withPublic[realm('older')]);
      assert.strictEqual(older.user, user);
      assert.strictEqual(older.realm, realm('older'));
      assert.deepEqual(older.permissions, ['read', 'write']);
      assert.strictEqual(older.sessionRoom, '!room:localhost');
      assert.strictEqual(older.realmServerURL, SERVER);

      let ownOnly = await outcomeOf(
        mintRealmSessions,
        host(),
        sessionOf(user),
        { includePublicRealms: false },
      );
      if (isRefusal(ownOnly)) {
        throw new Error(`refused: ${ownOnly.message}`);
      }
      assert.deepEqual(
        Object.keys(ownOnly),
        [realm('newer'), realm('older')],
        'without public realms, only the realms with a row of their own',
      );
    });

    test('refuses a user with no account, a caller who is no user, and a delegated session', async function (assert) {
      let noAccount = await outcomeOf(
        mintRealmSessions,
        host(),
        sessionOf(newUser('nobody')),
        { includePublicRealms: true },
      );
      assert.true(isRefusal(noAccount));
      assert.strictEqual((noAccount as Refusal).reason.code, 'unprocessable');
      assert.strictEqual(
        (noAccount as Refusal).message,
        'User in JWT not found',
      );

      let anonymous = await outcomeOf(
        mintRealmSessions,
        host(),
        { kind: 'anonymous' },
        { includePublicRealms: true },
      );
      assert.strictEqual(
        (anonymous as Refusal).reason?.code,
        'authentication-required',
      );

      let user = newUser('delegated');
      await getOrCreateUser(db, user);
      let delegated = await outcomeOf(
        mintRealmSessions,
        host(),
        {
          ...sessionOf(user),
          via: 'delegated',
          limits: { boundRealm: `${SERVER}somewhere/` },
        },
        { includePublicRealms: true },
      );
      assert.strictEqual(
        (delegated as Refusal).reason?.code,
        'authentication-required',
        'a delegated session mints no sessions',
      );
    });
  });

  module('runCommand', function () {
    // A prerenderer that records the commands it is asked to run, and a tab
    // credential minter of each kind that records what it minted.
    function host(
      runs: Parameters<Prerenderer['runCommand']>[0][],
      minted: { kind: 'session' | 'tab'; args: unknown }[],
      runResult: () => Promise<any> = async () => ({
        status: 'ready',
        cardResultString: 'done',
      }),
    ) {
      return {
        ...clearedDepsFor(db, SERVER),
        prerenderer: {
          runCommand: async (
            args: Parameters<Prerenderer['runCommand']>[0],
          ) => {
            runs.push(args);
            return await runResult();
          },
        } as unknown as Prerenderer,
        createPrerenderAuth: (
          userId: string,
          permissions: RealmPermissions,
          opts?: unknown,
        ) => {
          minted.push({ kind: 'session', args: { userId, permissions, opts } });
          return 'session-auth';
        },
        createOAuthTabAuth: ((args) => {
          minted.push({ kind: 'tab', args });
          return 'tab-auth';
        }) as CreateOAuthTabAuth,
      };
    }

    async function writableRealm(user: string) {
      let { realm, grant } = realmsOf(db, `${SERVER}cmd-${uuidv4()}`);
      await grant('workspace', { [user]: ['read', 'write'] });
      return realm('workspace');
    }

    function inputFor(realmURL: string): RunCommandInput {
      return {
        realmURL,
        command: `${realmURL}commands/do-it/default`,
        commandInput: { greeting: 'hi' },
        realms: null,
      };
    }

    test('the descriptor asks a user at write, about nothing but the caller, and refuses the connector', function (assert) {
      assert.deepEqual(
        { ...runCommandDescriptor },
        {
          name: 'runCommand',
          level: 'write',
          target: 'caller',
          posture: { callers: 'user', refusesConnector: true },
        },
      );
    });

    test("a user's command runs with command sessions for its realm, and answers the command's result", async function (assert) {
      let user = newUser('runner');
      let realmURL = await writableRealm(user);
      let runs: Parameters<Prerenderer['runCommand']>[0][] = [];
      let minted: { kind: 'session' | 'tab'; args: any }[] = [];
      let result = await outcomeOf(
        runCommand,
        host(runs, minted),
        sessionOf(user),
        inputFor(realmURL),
      );
      assert.deepEqual(result, { status: 'ready', cardResultString: 'done' });
      assert.deepEqual(
        minted,
        [
          {
            kind: 'session',
            args: {
              userId: user,
              permissions: { [realmURL]: ['read', 'write'] },
              opts: { commandSession: true },
            },
          },
        ],
        'the tab holds command sessions, and no tab token',
      );
      assert.strictEqual(runs.length, 1);
      assert.strictEqual(runs[0].userId, user);
      assert.strictEqual(runs[0].auth, 'session-auth');
    });

    test("an OAuth caller's command runs with tab tokens its grant bounds, never the user's sessions", async function (assert) {
      let user = newUser('oauth-runner');
      let realmURL = await writableRealm(user);
      let runs: Parameters<Prerenderer['runCommand']>[0][] = [];
      let minted: { kind: 'session' | 'tab'; args: any }[] = [];
      let result = await outcomeOf(
        runCommand,
        host(runs, minted),
        oauthCallerOf(user, ['boxel:read', 'boxel:write']),
        inputFor(realmURL),
      );
      assert.deepEqual(result, { status: 'ready', cardResultString: 'done' });
      assert.deepEqual(minted, [
        {
          kind: 'tab',
          args: {
            userId: user,
            permissions: { [realmURL]: ['read', 'write'] },
            grantId: 'grant-1',
            resource: BOXEL_API.id,
            scopes: ['boxel:read', 'boxel:write'],
            purpose: 'run-command',
            permissionCeiling: 'write',
          },
        },
      ]);
      assert.strictEqual(runs[0].auth, 'tab-auth');
    });

    test('an OAuth caller whose scopes only read is refused before anything is minted or run', async function (assert) {
      let user = newUser('reader');
      let realmURL = await writableRealm(user);
      let runs: Parameters<Prerenderer['runCommand']>[0][] = [];
      let minted: { kind: 'session' | 'tab'; args: any }[] = [];
      let refused = await outcomeOf(
        runCommand,
        host(runs, minted),
        oauthCallerOf(user, ['boxel:read']),
        inputFor(realmURL),
      );
      assert.strictEqual((refused as Refusal).reason?.code, 'ceiling-exceeded');
      assert.deepEqual(minted, []);
      assert.deepEqual(runs, []);
    });

    test('a command in a realm the user can’t reach is an error result, and nothing runs', async function (assert) {
      let user = newUser('outsider');
      let realmURL = await writableRealm(newUser('owner'));
      let runs: Parameters<Prerenderer['runCommand']>[0][] = [];
      let result = await outcomeOf(
        runCommand,
        host(runs, []),
        sessionOf(user),
        inputFor(realmURL),
      );
      assert.deepEqual(result, {
        status: 'error',
        error: `${user} does not have permissions in ${realmURL}`,
      });
      assert.deepEqual(runs, []);
    });

    test("a prerenderer that fails is the procedure's failure, without the prerenderer's words", async function (assert) {
      let user = newUser('unlucky');
      let realmURL = await writableRealm(user);
      try {
        await outcomeOf(
          runCommand,
          host([], [], async () => {
            throw new Error('manager at http://internal:4221 said 502');
          }),
          sessionOf(user),
          inputFor(realmURL),
        );
        assert.ok(false, 'the call fails');
      } catch (e) {
        assert.true(e instanceof ProcedureFailure);
        assert.strictEqual((e as ProcedureFailure).status, 500);
        assert.strictEqual(
          (e as ProcedureFailure).message,
          'Run command failed',
        );
      }
    });
  });

  module('createServerSession', function () {
    const PAIRED = 'localhost';

    // A homeserver that vouches for `vouchesFor` and records what it was
    // asked to verify.
    function host(
      vouchesFor: string | undefined,
      asked: { token: string; server: string }[] = [],
    ) {
      return {
        ...clearedDepsFor(db, SERVER),
        matrixClient: {
          serverName: PAIRED,
          isTokenValid: async () => true,
          getUserId: () => `@realm_server:${PAIRED}`,
          verifyOpenIdToken: async (token: string, server: string) => {
            asked.push({ token, server });
            return vouchesFor;
          },
          createDM: async () => {
            throw new Error('every user under test has a session room');
          },
        } as unknown as MatrixClient,
        realmSecretSeed,
        accountSetupCallerLimit: undefined,
      };
    }

    function inputOf(body: unknown): CreateServerSessionInput {
      return {
        body: typeof body === 'string' ? body : JSON.stringify(body),
      };
    }

    test('the descriptor opens the call to anyone, about nothing but the caller', function (assert) {
      assert.deepEqual(
        { ...createServerSessionDescriptor },
        {
          name: 'createServerSession',
          level: 'read',
          target: 'caller',
          posture: { callers: 'user-or-anonymous' },
        },
      );
    });

    test('exchanges a token its homeserver vouches for for a session in its session room, with the lifetime asked for', async function (assert) {
      let user = newUser('signer');
      await getOrCreateUser(db, user);
      await upsertSessionRoom(db, user, '!signer-room:localhost');
      let asked: { token: string; server: string }[] = [];

      let short = await outcomeOf(
        createServerSession,
        host(user, asked),
        { kind: 'anonymous' },
        inputOf({ access_token: 'openid-token' }),
      );
      if (isRefusal(short) || short.kind !== 'session') {
        throw new Error(`no session: ${JSON.stringify(short)}`);
      }
      let claims = claimsOf(short.jwt);
      assert.strictEqual(claims.user, user);
      assert.strictEqual(claims.sessionRoom, '!signer-room:localhost');
      assert.deepEqual(asked, [{ token: 'openid-token', server: PAIRED }]);

      let extended = await outcomeOf(
        createServerSession,
        host(user),
        { kind: 'anonymous' },
        inputOf({ access_token: 'openid-token', lifetime: 'extended' }),
      );
      if (isRefusal(extended) || extended.kind !== 'session') {
        throw new Error(`no session: ${JSON.stringify(extended)}`);
      }
      let extendedClaims = claimsOf(extended.jwt);
      assert.true(
        extendedClaims.exp - extendedClaims.iat > claims.exp - claims.iat,
        'an extended session outlives the default one',
      );
    });

    test('a body that carries no token it can verify mints nothing', async function (assert) {
      let asked: { token: string; server: string }[] = [];
      let notJSON = await outcomeOf(
        createServerSession,
        host('@anyone:localhost', asked),
        { kind: 'anonymous' },
        inputOf('not json'),
      );
      assert.deepEqual(notJSON, {
        kind: 'bad-request',
        message: JSON.stringify({ errors: ['Request body is not valid JSON'] }),
      });
      let noToken = await outcomeOf(
        createServerSession,
        host('@anyone:localhost', asked),
        { kind: 'anonymous' },
        inputOf({}),
      );
      assert.deepEqual(noToken, {
        kind: 'bad-request',
        message: JSON.stringify({
          errors: ["Request body missing 'access_token' property"],
        }),
      });
      assert.deepEqual(asked, [], 'no homeserver is asked for either');

      let unvouched = await outcomeOf(
        createServerSession,
        host(undefined),
        { kind: 'anonymous' },
        inputOf({ access_token: 'forged' }),
      );
      assert.deepEqual(unvouched, {
        kind: 'bad-request',
        message: JSON.stringify({ errors: ['Unable to verify OpenID token'] }),
      });
    });
  });

  // The services the realm server admits on a call about itself, each only
  // on the route that names it.
  const AI_BOT: ServiceRequester = { kind: 'service', service: 'ai-bot' };
  function operatorFor(scope: string): ServiceRequester {
    return { kind: 'service', service: 'operator', scope, issuedAt: ISSUED_AT };
  }
  const ABOUT_THE_SERVER: Target = { kind: 'server' };

  module('mintDelegatedSession', function () {
    function host() {
      return {
        ...clearedDepsFor(db, SERVER),
        matrixClient: { serverName: 'localhost' } as unknown as MatrixClient,
        realmSecretSeed,
      };
    }

    function inputOf(body: unknown) {
      return { body: typeof body === 'string' ? body : JSON.stringify(body) };
    }

    test('the descriptor asks the ai-bot service, about the server', function (assert) {
      assert.deepEqual(
        { ...mintDelegatedSessionDescriptor },
        {
          name: 'mintDelegatedSession',
          level: 'read',
          target: 'server',
          posture: { callers: 'service', service: { name: 'ai-bot' } },
        },
      );
    });

    test('mints a read-only delegated session for a user who may read the realm, and none for one who may not', async function (assert) {
      let reader = newUser('reader');
      let stranger = newUser('stranger');
      let realm = 'http://127.0.0.1:4444/delegated/';
      await insertPermissions(db, new URL(realm), { [reader]: ['read'] });

      let minted = await outcomeOf(
        mintDelegatedSession,
        host(),
        AI_BOT,
        // The realm without its trailing slash names the same realm.
        inputOf({ onBehalfOf: reader, realm: realm.slice(0, -1) }),
        ABOUT_THE_SERVER,
      );
      if (isRefusal(minted) || minted.kind !== 'session') {
        throw new Error(`expected a session, got ${JSON.stringify(minted)}`);
      }
      assert.strictEqual(minted.realm, realm);
      let verified = jwt.verify(minted.token, realmSecretSeed) as Record<
        string,
        any
      >;
      assert.deepEqual(
        {
          user: verified.user,
          realm: verified.realm,
          permissions: verified.permissions,
          delegated: verified.delegated,
          lifetime: verified.exp - verified.iat,
        },
        {
          user: reader,
          realm,
          permissions: ['read'],
          delegated: true,
          lifetime: 30 * 60,
        },
      );

      assert.deepEqual(
        await outcomeOf(
          mintDelegatedSession,
          host(),
          AI_BOT,
          inputOf({ onBehalfOf: stranger, realm }),
          ABOUT_THE_SERVER,
        ),
        {
          kind: 'no-read-access',
          message: `User ${stranger} has no read access to ${realm}`,
        },
      );
    });

    test('a body that names no user or no realm mints nothing', async function (assert) {
      let cases: [unknown, string][] = [
        ['not json', 'Request body is not valid JSON'],
        [
          { realm: 'http://127.0.0.1:4444/r/' },
          'Request body must include a non-empty "onBehalfOf" string',
        ],
        [
          { onBehalfOf: '@a:localhost' },
          'Request body must include a non-empty "realm" string',
        ],
        [
          { onBehalfOf: '@a:localhost', realm: 'not a url' },
          '"realm" is not a valid URL: not a url',
        ],
      ];
      for (let [body, message] of cases) {
        assert.deepEqual(
          await outcomeOf(
            mintDelegatedSession,
            host(),
            AI_BOT,
            inputOf(body),
            ABOUT_THE_SERVER,
          ),
          { kind: 'bad-request', message },
          message,
        );
      }
    });

    test('refuses every caller but ai-bot: another service, an operator, a user', async function (assert) {
      let reader = newUser('reader');
      let realm = 'http://127.0.0.1:4444/delegated-refusals/';
      await insertPermissions(db, new URL(realm), { [reader]: ['read'] });
      for (let requester of [
        { kind: 'service', service: 'monitoring' } as ServiceRequester,
        operatorFor('diagnostic-render'),
        sessionOf(reader),
      ]) {
        let outcome = await outcomeOf(
          mintDelegatedSession,
          host(),
          requester,
          inputOf({ onBehalfOf: reader, realm }),
          ABOUT_THE_SERVER,
        );
        assert.true(
          isRefusal(outcome),
          `${JSON.stringify(requester)} is refused`,
        );
      }
    });
  });

  module('mintDiagnosticSessions', function () {
    const REALM = 'http://127.0.0.1:4444/diagnosed/';
    const OTHER = 'http://127.0.0.1:4444/also-read/';
    const PRIVATE = 'http://127.0.0.1:4444/someone-elses/';
    const CARD = `${REALM}Pet/mango`;

    // A mounted realm, of which the procedure reads only its URL and owner.
    function host(owner: string) {
      return {
        ...clearedDepsFor(db, SERVER),
        realmSecretSeed,
        hostURL: new URL('http://127.0.0.1:4200'),
        realms: [
          { url: REALM, getRealmOwnerUserId: async () => owner },
        ] as unknown as RealmServerDeps['realms'],
        reconciler: {
          mounted: new Map(),
          knownByUrl: new Map(),
          lookupOrMount: async () => undefined,
        } as unknown as RealmServerDeps['reconciler'],
      };
    }

    function inputOf(body: unknown) {
      return { body: typeof body === 'string' ? body : JSON.stringify(body) };
    }

    test('the descriptor asks an operator whose token names diagnostic-render, about the server', function (assert) {
      assert.deepEqual(
        { ...mintDiagnosticSessionsDescriptor },
        {
          name: 'mintDiagnosticSessions',
          level: 'read',
          target: 'server',
          posture: {
            callers: 'service',
            service: { name: 'operator', scope: 'diagnostic-render' },
          },
        },
      );
    });

    test("mints a session for each realm the owner may read, as the owner, and only the card's realm when asked", async function (assert) {
      let owner = newUser('owner');
      await insertPermissions(db, new URL(OTHER), { [owner]: ['read'] });
      await insertPermissions(db, new URL(PRIVATE), {
        [newUser('someone-else')]: ['read'],
      });
      let minted = await outcomeOf(
        mintDiagnosticSessions,
        host(owner),
        operatorFor('diagnostic-render'),
        inputOf({ card: CARD, note: 'support ticket 1: card renders blank' }),
        ABOUT_THE_SERVER,
      );
      if (isRefusal(minted) || minted.kind !== 'minted') {
        throw new Error(`expected a mint, got ${JSON.stringify(minted)}`);
      }
      let { sessions } = minted;
      assert.deepEqual(
        {
          card: sessions.card,
          realm: sessions.realm,
          user: sessions.user,
          scope: sessions.scope,
          hostURL: sessions.hostURL,
        },
        {
          card: CARD,
          realm: REALM,
          user: owner,
          scope: 'owner-read-set',
          hostURL: 'http://127.0.0.1:4200/',
        },
      );
      // Its own realm and the one the owner may read are in the read set
      // (beside the realms anyone may read); a realm only someone else may
      // read is not.
      assert.true(sessions.realms.includes(REALM), 'its own realm');
      assert.true(sessions.realms.includes(OTHER), 'a realm the owner reads');
      assert.false(sessions.realms.includes(PRIVATE), "someone else's realm");
      let byRealm = JSON.parse(sessions.session) as Record<string, string>;
      assert.deepEqual(
        Object.keys(byRealm).sort(),
        [...sessions.realms].sort(),
        'one session per realm in the read set',
      );
      let claims = jwt.verify(
        byRealm[REALM],
        diagnosticSessionSecret(realmSecretSeed),
      ) as Record<string, any>;
      assert.deepEqual(
        {
          user: claims.user,
          permissions: claims.permissions,
          realmAuthority: claims.realmAuthority,
          id: claims.diagnostic.id,
          note: claims.diagnostic.note,
        },
        {
          user: owner,
          permissions: ['read'],
          realmAuthority: true,
          id: sessions.id,
          note: 'support ticket 1: card renders blank',
        },
      );

      let realmOnly = await outcomeOf(
        mintDiagnosticSessions,
        host(owner),
        operatorFor('diagnostic-render'),
        inputOf({ card: CARD, note: 'just its realm', realmOnly: true }),
        ABOUT_THE_SERVER,
      );
      if (isRefusal(realmOnly) || realmOnly.kind !== 'minted') {
        throw new Error(`expected a mint, got ${JSON.stringify(realmOnly)}`);
      }
      assert.strictEqual(realmOnly.sessions.scope, 'realm');
      assert.deepEqual(realmOnly.sessions.realms, [REALM]);
    });

    test('a body without a note, a card URL, or a card on this server mints nothing', async function (assert) {
      let owner = newUser('owner');
      let cases: [unknown, unknown][] = [
        ['not json', { kind: 'bad-request', message: 'the body is not JSON' }],
        [
          [1],
          { kind: 'bad-request', message: 'the body must be a JSON object' },
        ],
        [
          { card: CARD, note: '  ' },
          {
            kind: 'bad-request',
            message: 'a note saying who is asking and why is required',
          },
        ],
        [
          { card: CARD, note: 'x'.repeat(301) },
          {
            kind: 'bad-request',
            message: 'the note is longer than 300 characters',
          },
        ],
        [
          { card: CARD, note: 'why', realmOnly: 'yes' },
          { kind: 'bad-request', message: 'realmOnly must be a boolean' },
        ],
        [
          { card: 'not a url', note: 'why' },
          { kind: 'bad-request', message: 'card must be a URL' },
        ],
        [
          { card: 'http://127.0.0.1:4444/elsewhere/card', note: 'why' },
          {
            kind: 'no-realm',
            message:
              'no realm on this server holds http://127.0.0.1:4444/elsewhere/card',
          },
        ],
      ];
      for (let [body, expected] of cases) {
        assert.deepEqual(
          await outcomeOf(
            mintDiagnosticSessions,
            host(owner),
            operatorFor('diagnostic-render'),
            inputOf(body),
            ABOUT_THE_SERVER,
          ),
          expected,
          JSON.stringify(body),
        );
      }
    });

    test('refuses every caller but an operator for diagnostic-render: another scope, ai-bot, a user', async function (assert) {
      let owner = newUser('owner');
      for (let requester of [
        operatorFor('system-keys'),
        AI_BOT,
        sessionOf(owner),
      ]) {
        let outcome = await outcomeOf(
          mintDiagnosticSessions,
          host(owner),
          requester,
          inputOf({ card: CARD, note: 'why' }),
          ABOUT_THE_SERVER,
        );
        assert.true(
          isRefusal(outcome),
          `${JSON.stringify(requester)} is refused`,
        );
      }
    });
  });
});
