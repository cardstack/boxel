import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomUUID } from 'crypto';
import Koa from 'koa';
import supertest from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import {
  createAutomationRun,
  finishAutomationRun,
  getAutomationRun,
  getOrCreateUser,
  insertPermissions,
  param,
  query,
  revokeUserSessions,
  ri,
  rri,
  startAutomationRunAttempt,
  type AutomationRun,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { RunTokenContext } from '@cardstack/runtime-common/run-token';
import {
  defineProcedure,
  mint,
  ProcedureFailure,
  type ProcedureRun,
} from '@cardstack/runtime-common/realm-procedures/contract';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { disclose } from '@cardstack/runtime-common/realm-procedures/disclose';
import type {
  Requester,
  RunRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import { clear } from '../../realm-procedures/clear.ts';
import type {
  ServerClearance,
  Target,
} from '../../realm-procedures/clearance.ts';
import type {
  ServerCallers,
  ServerDescriptor,
  ServerPosture,
  ServerProcedure,
} from '../../realm-procedures/procedure.ts';
import {
  answerRefusal,
  callerTarget,
  realmTarget,
  serve,
  type ServeCodec,
} from '../../realm-procedures/http.ts';
import { setRequester } from '../../middleware/index.ts';
import {
  anonymousRequester,
  requesterFromOAuthCaller,
  requesterFromRunToken,
} from '../../realm-procedures/requester.ts';
import { setupDB } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';
import { logLinesDuring } from '../helpers/log-capture.ts';
import { pseudonym } from '../../lib/oauth-provider/events.ts';
import {
  MCP_RESOURCE_PATH,
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { resourcePath } from '../../lib/oauth-provider/resource.ts';

// ============================================================================
// The realm server's Clear, step by step, with no server mounted: what each
// step refuses and what it admits, for a call about its caller and a call
// about one realm. Permission rows, accounts and secure sessions are written
// to the database directly.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;
const OTHER_REALM = `${SERVER}someone/other/`;
const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

// A descriptor for a route open to users, unless the posture says who else
// it admits.
function descriptor(
  level: ServerDescriptor['level'],
  target: ServerDescriptor['target'],
  posture: Partial<ServerPosture> = {},
): ServerDescriptor {
  return {
    name: `test-${level}-${target}`,
    level,
    target,
    posture: { callers: 'user', ...posture },
  };
}

function session(user: string, more: Partial<UserRequester> = {}): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
    ...more,
  };
}

function oauth(
  user: string,
  scopes: string[],
  ceiling?: 'read' | 'write',
): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'oauth',
    issuedAt: ISSUED_AT,
    oauth: { clientId: 'boxel-cli', scopes, resourceScopes: BOXEL_API.scopes },
    limits: ceiling ? { ceiling } : {},
  };
}

// The realm a clearance's subject judged, or a failed test.
function realmSubject(clearance: ServerClearance<Requester>) {
  if (clearance.subject.kind !== 'realm') {
    throw new Error(`not a realm subject: ${clearance.subject.kind}`);
  }
  return clearance.subject;
}

function person(name: string) {
  return `@${name}-${uuidv4()}:localhost`;
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  function clearFor(
    requester: Requester,
    d: ServerDescriptor,
    target: Target = { kind: 'caller' },
  ) {
    return clear(requester, d, target, 'http', clearedDepsFor(db, SERVER));
  }

  async function cleared_(
    requester: Requester,
    d: ServerDescriptor,
    target?: Target,
  ): Promise<ServerClearance<Requester>> {
    let outcome = await clearFor(requester, d, target);
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.kind}: ${outcome.message}`);
    }
    return outcome;
  }

  async function refused(
    requester: Requester,
    d: ServerDescriptor,
    target?: Target,
  ) {
    let outcome = await clearFor(requester, d, target);
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return outcome;
  }

  // A realm under this server with the rows given, as a target that names it.
  async function realm(
    permissions: RealmPermissions,
    { path = `test/${uuidv4()}/`, archived = false } = {},
  ): Promise<Extract<Target, { kind: 'realm' }>> {
    let url = `${SERVER}${path}`;
    await insertPermissions(db, new URL(url), permissions);
    if (archived) {
      await query(db, [
        'INSERT INTO realm_metadata (url, archived_at) VALUES (',
        param(url),
        ', NOW())',
      ]);
    }
    return {
      kind: 'realm',
      realm: url,
      registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
    };
  }

  async function secureSessionRow(
    user: string,
    {
      expired = false,
      client = 'cli',
    }: { expired?: boolean; client?: 'cli' | 'window' } = {},
  ): Promise<string> {
    let id = randomUUID();
    await db.execute(
      `INSERT INTO secure_sessions (id, user_id, client, sign_in_proof, expires_at)
         VALUES ($1, $2, $3, $4, NOW() + interval '${expired ? '-1' : '1'} hour')`,
      { bind: [id, user, client, `test:${id}`] },
    );
    return id;
  }

  module('its arguments', function () {
    test('a target of another kind than the descriptor names is a wiring fault', async function (assert) {
      let target = await realm({});
      await assert.rejects(
        clearFor(session(person('a')), descriptor('read', 'caller'), target),
        /names a caller target, but was cleared for a realm/,
      );
    });

    test('only a route for a service, naming it, or for worker jobs clears the server as a target', async function (assert) {
      await assert.rejects(
        clearFor(session(person('a')), descriptor('read', 'server'), {
          kind: 'server',
        }),
        /only a service or a worker job for it/,
        'a route for users',
      );
      await assert.rejects(
        clearFor(
          { kind: 'service', service: 'monitoring' },
          descriptor('read', 'caller', {
            callers: 'service',
            service: { name: 'monitoring' },
          }),
        ),
        /a service is cleared only for the server/,
        'a service route about its caller',
      );
      await assert.rejects(
        clearFor(
          { kind: 'service', service: 'monitoring' },
          descriptor('read', 'server', { callers: 'service' }),
          { kind: 'server' },
        ),
        /admits a service without naming it/,
      );
      await assert.rejects(
        clearFor(
          { kind: 'worker' },
          descriptor('write', 'server', {
            callers: 'worker',
            service: { name: 'deploy' },
          }),
          { kind: 'server' },
        ),
        /names a service, but admits worker/,
      );
    });

    test('a route that refuses the connector names its caller or one realm', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read'] });
      await assert.rejects(
        clearFor(
          session(user),
          descriptor('read', 'realms', { refusesConnector: true }),
          { kind: 'realms', realms: [target.realm] } as Target,
        ),
        /refuses the connector, which is judged only for a caller or realm target/,
      );
    });

    test('a call about the server asks for no session of its caller', async function (assert) {
      for (let option of [
        { requiresSecureSession: true },
        { ownSessionOnly: true },
        { asPerson: true },
      ] as const) {
        await assert.rejects(
          clearFor(
            { kind: 'service', service: 'deploy' },
            descriptor('write', 'server', {
              callers: 'service',
              service: { name: 'deploy' },
              ...option,
            }),
            { kind: 'server' },
          ),
          /whose callers have no session of their own/,
          Object.keys(option)[0],
        );
      }
    });

    test('an operator route names the scope of the tokens it admits', function (assert) {
      // @ts-expect-error an operator route must name its scope
      let unscoped: ServerPosture['service'] = { name: 'operator' };
      let misspelled: ServerPosture['service'] = {
        name: 'operator',
        // @ts-expect-error a scope is one of the operator token's scopes
        scope: 'system-key',
      };
      assert.deepEqual(
        [unscoped?.name, misspelled?.name],
        ['operator', 'operator'],
      );
    });
  });

  module('1, for a service: the one the route names', function () {
    const operator = (scope: string): Requester => ({
      kind: 'service',
      service: 'operator',
      scope,
      issuedAt: ISSUED_AT,
    });

    test('the named service is cleared about the server', async function (assert) {
      let monitor: Requester = { kind: 'service', service: 'monitoring' };
      let clearance = await cleared_(
        monitor,
        descriptor('read', 'server', {
          callers: 'service',
          service: { name: 'monitoring' },
        }),
        { kind: 'server' },
      );
      assert.strictEqual(clearance.requester, monitor);
      assert.deepEqual(clearance.subject, { kind: 'server' });
      assert.strictEqual(clearance.level, 'read');
    });

    test('an operator token is cleared only for the scope the route names', async function (assert) {
      let d = descriptor('write', 'server', {
        callers: 'service',
        service: { name: 'operator', scope: 'system-keys' },
      });
      let clearance = await cleared_(operator('system-keys'), d, {
        kind: 'server',
      });
      assert.deepEqual(clearance.subject, { kind: 'server' });
      let refusal = await refused(operator('data-keys'), d, {
        kind: 'server',
      });
      assert.strictEqual(refusal.kind, 'unauthenticated');
    });

    test('everyone else is refused, naming nobody', async function (assert) {
      let d = descriptor('read', 'server', {
        callers: 'service',
        service: { name: 'deploy' },
      });
      for (let requester of [
        { kind: 'worker' },
        { kind: 'service', service: 'monitoring' },
        operator('system-keys'),
        session(person('a')),
        { kind: 'anonymous' },
        { kind: 'unidentified' },
      ] as Requester[]) {
        let refusal = await refused(requester, d, { kind: 'server' });
        assert.strictEqual(
          refusal.kind,
          'unauthenticated',
          JSON.stringify(requester),
        );
        assert.strictEqual(refusal.requester, requester);
      }
    });

    test('a route for users refuses a service', async function (assert) {
      let refusal = await refused(
        { kind: 'service', service: 'monitoring' },
        descriptor('read', 'caller'),
      );
      assert.strictEqual(refusal.kind, 'unauthenticated');
    });
  });

  module('1. who may call', function () {
    test('a route for users refuses everyone else, naming nobody', async function (assert) {
      let d = descriptor('read', 'caller');
      for (let requester of [
        { kind: 'anonymous' },
        { kind: 'unidentified' },
        { kind: 'realm-internal' },
        {
          kind: 'run',
          bearer: person('run'),
          run: { id: uuidv4(), attempt: 1 },
        },
      ] as Requester[]) {
        let refusal = await refused(requester, d);
        assert.strictEqual(refusal.kind, 'unauthenticated', requester.kind);
        assert.deepEqual(refusal.reason, { code: 'authentication-required' });
        assert.strictEqual(refusal.message, 'a token is required');
        assert.strictEqual(refusal.requester, requester, 'names its requester');
      }
    });

    test('a user is cleared, as the effective user', async function (assert) {
      let user = person('a');
      let requester = session(user);
      let clearance = await cleared_(requester, descriptor('read', 'caller'));
      assert.deepEqual(
        clearance,
        mint<ServerClearance<Requester>>({
          requester,
          effectiveUser: user,
          level: 'read',
          transport: 'http',
          subject: { kind: 'caller' },
        }),
      );
    });

    test('a route open to callers with no credential admits them, judged by the realm’s `*` row', async function (assert) {
      let d = descriptor('read', 'realm', { callers: 'user-or-anonymous' });
      let open = await realm({ '*': ['read'] });
      let closed = await realm({ [person('owner')]: ['read', 'write'] });
      let clearance = await cleared_({ kind: 'anonymous' }, d, open);
      assert.strictEqual(clearance.effectiveUser, undefined);
      assert.deepEqual(realmSubject(clearance).actions, ['read']);
      let refusal = await refused({ kind: 'anonymous' }, d, closed);
      assert.strictEqual(refusal.kind, 'unauthenticated');
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(
        refusal.message,
        `Authorization required for realm ${closed.realm}`,
      );
    });
  });

  module('1. a worker job', function () {
    const WORKER_ROUTE = { callers: 'worker', refuseArchived: true } as const;

    test('is refused by every route that does not name it', async function (assert) {
      for (let callers of [
        'user',
        'user-or-anonymous',
        'run',
        'user-or-run',
      ] as const) {
        let refusal = await refused(
          { kind: 'worker' },
          descriptor('write', 'caller', { callers }),
        );
        assert.strictEqual(refusal.kind, 'unauthenticated', callers);
      }
    });

    test('a route for worker jobs refuses everyone else, whatever they may do in the realm', async function (assert) {
      let owner = person('owner');
      let target = await realm({
        '*': ['read', 'write'],
        [owner]: ['read', 'write', 'realm-owner'],
      });
      for (let requester of [
        session(owner),
        { kind: 'anonymous' },
        { kind: 'unidentified' },
        { kind: 'realm-internal' },
      ] as Requester[]) {
        let refusal = await refused(
          requester,
          descriptor('write', 'realm', WORKER_ROUTE),
          target,
        );
        assert.notStrictEqual(
          refusal.reason.code,
          'archived',
          `${requester.kind}: ${refusal.message}`,
        );
      }
    });

    test('is cleared to write a realm whose ACL names nobody, as no user', async function (assert) {
      let clearance = await cleared_(
        { kind: 'worker' },
        descriptor('write', 'realm', WORKER_ROUTE),
        await realm({}),
      );
      assert.deepEqual(clearance.requester, { kind: 'worker' });
      assert.strictEqual(clearance.effectiveUser, undefined);
    });

    test('is cleared about the server by a route for worker jobs, which refuses a service', async function (assert) {
      let d = descriptor('write', 'server', { callers: 'worker' });
      let clearance = await cleared_({ kind: 'worker' }, d, {
        kind: 'server',
      });
      assert.deepEqual(clearance.requester, { kind: 'worker' });
      assert.deepEqual(clearance.subject, { kind: 'server' });
      for (let requester of [
        { kind: 'service', service: 'deploy' },
        session(person('a')),
        { kind: 'anonymous' },
      ] as Requester[]) {
        let refusal = await refused(requester, d, { kind: 'server' });
        assert.strictEqual(
          refusal.kind,
          'unauthenticated',
          JSON.stringify(requester),
        );
      }
    });

    test('is refused by the archived seal', async function (assert) {
      let target = await realm({}, { archived: true });
      let refusal = await refused(
        { kind: 'worker' },
        descriptor('write', 'realm', WORKER_ROUTE),
        target,
      );
      assert.deepEqual(refusal.reason, { code: 'archived' });
      assert.strictEqual(refusal.message, `${target.realm} is archived`);
    });
  });

  module('2. what the credential allows', function () {
    test('a connector caller is refused a route that asks for administrators or refuses the connector, whatever its scopes, and a Boxel API token is not', async function (assert) {
      let user = person('a');
      let own = await realm({ [user]: ['read', 'write', 'realm-owner'] });
      let caller = {
        user,
        userId: uuidv4(),
        grantId: uuidv4(),
        clientId: 'some-app',
        scopes: ['boxel:read', 'boxel:write'],
        grantCreatedAt: ISSUED_AT,
      };
      let mcp = buildRegistry(SERVER).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      )!;
      let connector = requesterFromOAuthCaller(caller, mcp);
      let boxelApi = requesterFromOAuthCaller(caller, BOXEL_API);

      for (let d of [
        descriptor('write', 'realm', { asAdministrator: true }),
        descriptor('read', 'realm', { refusesConnector: true }),
        descriptor('write', 'caller', { refusesConnector: true }),
        descriptor('write', 'caller', {
          refusesConnector: true,
          reachesNoRealm: true,
        }),
      ]) {
        let target: Target = d.target === 'realm' ? own : { kind: 'caller' };
        let refusal = await refused(connector, d, target);
        assert.strictEqual(refusal.kind, 'final', d.name);
        assert.deepEqual(refusal.reason, { code: 'forbidden' }, d.name);
        assert.strictEqual(
          refusal.message,
          'this can’t be done through /mcp',
          d.name,
        );
        assert.strictEqual(refusal.effectiveUser, user, d.name);
        await cleared_(boxelApi, d, target);
      }
      // Elsewhere a connector caller is judged as any OAuth caller.
      await cleared_(connector, descriptor('write', 'realm'), own);
    });

    test('a delegated or realm-bound credential speaks for nobody on a call about its caller', async function (assert) {
      let user = person('a');
      let d = descriptor('read', 'caller');
      for (let requester of [
        session(user, {
          via: 'delegated',
          limits: { boundRealm: OTHER_REALM },
        }),
        session(user, { via: 'delegated', limits: { boundRealm: '' } }),
        session(user, {
          via: 'diagnostic',
          limits: { boundRealm: OTHER_REALM },
        }),
      ]) {
        let refusal = await refused(requester, d);
        assert.strictEqual(refusal.kind, 'final');
        assert.deepEqual(refusal.reason, { code: 'authentication-required' });
        assert.strictEqual(refusal.message, 'Token invalid');
        assert.strictEqual(refusal.effectiveUser, user);
      }
      await cleared_(session(user, { via: 'diagnostic' }), d);
      assert.ok(true, 'an unbound diagnostic session reads as a session does');
    });

    test('a realm-bound credential reaches its own realm and no other', async function (assert) {
      let user = person('a');
      let own = await realm({ [user]: ['read'] });
      let other = await realm({ [user]: ['read'] });
      let requester = session(user, {
        via: 'delegated',
        limits: { boundRealm: own.realm },
      });
      let d = descriptor('read', 'realm');
      await cleared_(requester, d, own);
      let refusal = await refused(requester, d, other);
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(refusal.message, 'Token invalid');
    });

    test('a command session speaks for nobody about its caller, and reaches only the realms its command was given', async function (assert) {
      let user = person('a');
      let given = await realm({ [user]: ['read', 'write'] });
      let other = await realm({ [user]: ['read', 'write'] });
      let requester = session(user, {
        limits: { commandRealms: [given.realm] },
      });
      await cleared_(requester, descriptor('write', 'realm'), given);
      assert.ok(true, 'it writes a realm its command was given');
      for (let refusal of [
        await refused(requester, descriptor('read', 'caller')),
        await refused(requester, descriptor('read', 'realm'), other),
      ]) {
        assert.strictEqual(refusal.kind, 'final');
        assert.deepEqual(refusal.reason, { code: 'authentication-required' });
        assert.strictEqual(refusal.message, 'Token invalid');
      }
      let ownSession = await refused(
        requester,
        descriptor('read', 'realm', { ownSessionOnly: true }),
        given,
      );
      assert.deepEqual(
        ownSession.reason,
        { code: 'forbidden' },
        'it is not the user’s own session',
      );
    });

    test('a delegated or diagnostic session only reads', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read', 'write'] });
      for (let requester of [
        session(user, {
          via: 'delegated',
          limits: { boundRealm: target.realm },
        }),
        session(user, { via: 'diagnostic' }),
      ]) {
        let refusal = await refused(
          requester,
          descriptor('write', 'realm'),
          target,
        );
        assert.strictEqual(refusal.kind, 'final');
        assert.deepEqual(refusal.reason, { code: 'forbidden' });
        assert.strictEqual(
          refusal.message,
          `a ${(requester as UserRequester).via} session may only read`,
        );
      }
    });

    test('a route for the user’s own session refuses every other credential, in the route’s words', async function (assert) {
      let user = person('a');
      let d = descriptor('read', 'caller', {
        ownSessionOnly: true,
        messages: {
          ownSession: 'keys are managed only in their owner’s own session',
        },
      });
      for (let requester of [
        oauth(user, ['boxel:read'], 'read'),
        {
          ...(oauth(user, ['boxel:read'], 'read') as UserRequester),
          via: 'tab',
        } as Requester,
        session(user, { via: 'diagnostic' }),
        session(user, { limits: { realmAuthority: true } }),
      ]) {
        let refusal = await refused(requester, d);
        assert.strictEqual(refusal.kind, 'final');
        assert.deepEqual(refusal.reason, { code: 'forbidden' });
        assert.strictEqual(
          refusal.message,
          'keys are managed only in their owner’s own session',
        );
      }
      await cleared_(session(user), d);
      let unworded = await refused(
        oauth(user, ['boxel:read'], 'read'),
        descriptor('read', 'caller', { ownSessionOnly: true }),
      );
      assert.strictEqual(
        unworded.message,
        'this can be done only in the user’s own session',
        'the default wording',
      );
    });
  });

  module('2. a route that renders the caller’s code', function () {
    // Code the caller chose may run in a render only under a tab token
    // (ADR 021 §1.5); a route with no tab-token path refuses every credential
    // with a ceiling, whatever its scopes, before the ceiling is asked.
    test('refuses every credential with a ceiling, before the ceiling and the ACL', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read', 'write'] });
      let d = descriptor('read', 'realm', { rendersCallersCode: true });
      for (let [label, requester] of [
        ['a read token', oauth(user, ['boxel:read'], 'read')],
        ['a write token', oauth(user, ['boxel:read', 'boxel:write'], 'write')],
        ['a token with no realm scope', oauth(user, ['boxel:spend-credit'])],
        [
          'a tab token',
          {
            ...(oauth(user, ['boxel:read'], 'read') as UserRequester),
            via: 'tab',
          } as Requester,
        ],
        [
          'a connect session',
          session(user, {
            via: 'connect',
            limits: { ceiling: 'write', boundRealm: target.realm },
          }),
        ],
        [
          'a stranger’s read token',
          oauth(person('stranger'), ['boxel:read'], 'read'),
        ],
      ] as const) {
        let refusal = await refused(requester, d, target);
        assert.strictEqual(refusal.kind, 'final', `${label}: final`);
        assert.deepEqual(
          refusal.reason,
          { code: 'render-credential-unavailable' },
          `${label}: refused for the render`,
        );
        assert.strictEqual(
          refusal.message,
          'this runs code you chose in a render, and no credential your connection can limit exists for it yet',
          `${label}: worded`,
        );
      }
    });

    test('admits the user’s own session as the ACL allows', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read'] });
      let d = descriptor('read', 'realm', { rendersCallersCode: true });
      let clearance = await cleared_(session(user), d, target);
      assert.deepEqual(realmSubject(clearance).actions, ['read']);
      let stranger = await refused(session(person('stranger')), d, target);
      assert.deepEqual(stranger.reason, { code: 'forbidden' });
    });

    // A route that renders an OAuth caller under tab tokens minted from its
    // grant admits that caller, held to its ceiling like any other, and still
    // refuses every other credential with a ceiling.
    test('a route that mints tab tokens admits an OAuth access token with its grant, and refuses the rest', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read', 'write'] });
      let d = descriptor('read', 'realm', {
        rendersCallersCode: 'under-tab-tokens',
      });
      let withGrant = (requester: Requester) =>
        ({
          ...(requester as UserRequester),
          oauth: {
            ...(requester as UserRequester).oauth!,
            grant: { id: 'grant-1', userId: user },
          },
        }) as Requester;
      let clearance = await cleared_(
        withGrant(oauth(user, ['boxel:read'], 'read')),
        d,
        target,
      );
      assert.deepEqual(realmSubject(clearance).actions, ['read', 'write']);
      let atCeiling = await refused(
        withGrant(oauth(user, ['boxel:spend-credit'])),
        d,
        target,
      );
      assert.deepEqual(
        atCeiling.reason.code,
        'ceiling-exceeded',
        'a token with no realm scope meets the ceiling',
      );
      for (let [label, requester] of [
        ['a token without its grant', oauth(user, ['boxel:read'], 'read')],
        [
          'a tab token',
          {
            ...(withGrant(
              oauth(user, ['boxel:read'], 'read'),
            ) as UserRequester),
            via: 'tab',
          } as Requester,
        ],
        [
          'a connect session',
          session(user, {
            via: 'connect',
            limits: { ceiling: 'write', boundRealm: target.realm },
          }),
        ],
      ] as const) {
        let refusal = await refused(requester, d, target);
        assert.deepEqual(
          refusal.reason,
          { code: 'render-credential-unavailable' },
          `${label}: refused for the render`,
        );
      }
      let own = await cleared_(session(user), d, target);
      assert.deepEqual(
        realmSubject(own).actions,
        ['read', 'write'],
        'the user’s own session is admitted as before',
      );
    });

    test('a route that renders no caller’s code admits a token its ceiling reaches', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read'] });
      await cleared_(
        oauth(user, ['boxel:read'], 'read'),
        descriptor('read', 'realm'),
        target,
      );
      assert.ok(true, 'cleared');
    });
  });

  module('2, for a run: its admission', function () {
    const RUN_REALM = `${SERVER}someone/automations/`;

    // A run of an automation in `RUN_REALM` that attempt 1 has started,
    // acting as `actsAs`, who is a direct writer there unless `writer` is
    // false.
    async function runningRun(
      actsAs: string,
      { writer = true }: { writer?: boolean } = {},
    ): Promise<AutomationRun> {
      await insertPermissions(db, new URL(RUN_REALM), {
        [actsAs]: writer ? ['read', 'write'] : ['read'],
      });
      let pending = await createAutomationRun(db, {
        automationId: rri(`${RUN_REALM}Automation/nightly`),
        realm: ri(RUN_REALM),
        trigger: 'daily',
        slot: new Date().toISOString(),
        actsAs,
        dryRun: false,
      });
      let started = await startAutomationRunAttempt(db, pending.id, 1);
      if (started.kind !== 'run') {
        throw new Error(`expected the attempt to run, got ${started.kind}`);
      }
      return started.run;
    }

    // The requester a verified token for `run`'s attempt is, minted a minute
    // ago, naming `actsAs`.
    function runToken(
      run: AutomationRun,
      { actsAs = run.actsAs, attempt = 1 } = {},
    ): RunRequester {
      let now = Math.floor(Date.now() / 1000);
      let token: RunTokenContext = {
        runId: run.id,
        attempt,
        actsAs,
        realm: RUN_REALM,
        readRealms: [],
        grantedRealms: [],
        writeRealms: [],
        writesCap: 10,
        applyOnly: false,
        commit: false,
        iat: now - 60,
        exp: now + 600,
      };
      return requesterFromRunToken(token);
    }

    const RUN_ROUTE = descriptor('write', 'caller', { callers: 'run' });

    test('a running run is cleared as the person it acts as, with its row', async function (assert) {
      let actsAs = person('runner');
      let run = await runningRun(actsAs);
      let clearance = await cleared_(runToken(run), RUN_ROUTE);
      assert.strictEqual(clearance.requester.kind, 'run');
      assert.strictEqual(clearance.effectiveUser, actsAs);
      assert.deepEqual(clearance.subject, { kind: 'caller' });
      assert.strictEqual(clearance.admittedRun?.row.id, run.id);
      assert.strictEqual(clearance.admittedRun?.attempt, 1);
      assert.strictEqual(
        clearance.requester.kind === 'run'
          ? clearance.requester.run.automationId
          : undefined,
        run.automationId,
        "the requester names the run's automation, which its row gave",
      );
    });

    test('who may call: a run route refuses everyone but a run, and a user route refuses a run', async function (assert) {
      let run = await runningRun(person('runner'));
      let worded = descriptor('write', 'caller', {
        callers: 'run',
        messages: {
          anonymous: 'A call needs a run token',
          notACaller: 'Only a run may call',
        },
      });
      let anonymous = await refused({ kind: 'anonymous' }, worded);
      assert.strictEqual(anonymous.kind, 'unauthenticated');
      assert.deepEqual(anonymous.reason, { code: 'authentication-required' });
      assert.strictEqual(anonymous.message, 'A call needs a run token');
      for (let requester of [
        session(person('owner')),
        { kind: 'unidentified' } as Requester,
      ]) {
        let other = await refused(requester, worded);
        assert.strictEqual(other.kind, 'final');
        assert.deepEqual(other.reason, { code: 'forbidden' });
        assert.strictEqual(other.message, 'Only a run may call');
      }
      let unworded = await refused({ kind: 'unidentified' }, RUN_ROUTE);
      assert.strictEqual(unworded.message, 'a token is required');

      let onUserRoute = await refused(
        runToken(run),
        descriptor('write', 'caller'),
      );
      assert.deepEqual(onUserRoute.reason, {
        code: 'authentication-required',
      });
    });

    test('a route for users or runs admits both', async function (assert) {
      let run = await runningRun(person('runner'));
      let d = descriptor('write', 'caller', { callers: 'user-or-run' });
      assert.strictEqual(
        (await cleared_(runToken(run), d)).requester.kind,
        'run',
      );
      assert.strictEqual(
        (await cleared_(session(person('owner')), d)).requester.kind,
        'user',
      );
    });

    test('a run is cleared only for a call about its caller', async function (assert) {
      let run = await runningRun(person('runner'));
      await assert.rejects(
        clearFor(
          runToken(run),
          descriptor('read', 'realm', { callers: 'user-or-run' }),
          {
            kind: 'realm',
            realm: RUN_REALM,
            registry: { id: '1', diskId: 'd', kind: 'user' },
          },
        ),
        /admits a run, which is cleared only for a call about its caller/,
      );
    });

    test("a route that admits a run can't also ask for a user's session", async function (assert) {
      let run = await runningRun(person('runner'));
      for (let posture of [
        { requiresSecureSession: true as const },
        { ownSessionOnly: true as const },
      ]) {
        await assert.rejects(
          clearFor(
            runToken(run),
            descriptor('write', 'caller', {
              callers: 'user-or-run',
              ...posture,
            }),
          ),
          /has no secure session and no session of its own/,
        );
      }
    });

    test('a run whose person’s sessions were revoked after its token was minted is refused, in the route’s words', async function (assert) {
      let actsAs = person('runner');
      let run = await runningRun(actsAs);
      await revokeUserSessions(db, actsAs);
      let refusal = await refused(runToken(run), RUN_ROUTE);
      assert.strictEqual(refusal.kind, 'unauthenticated');
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.message, 'Session revoked');
      let worded = await refused(
        runToken(run),
        descriptor('write', 'caller', {
          callers: 'run',
          messages: { run: { revoked: 'The run token has been revoked' } },
        }),
      );
      assert.strictEqual(worded.message, 'The run token has been revoked');
    });

    test('a run its row refuses is refused 401, or 403 where the route words it so, naming its automation', async function (assert) {
      let actsAs = person('runner');
      let finished = await runningRun(actsAs);
      await finishAutomationRun(db, finished.id, 1, { state: 'complete' });
      let superseded = await runningRun(actsAs);
      await startAutomationRunAttempt(db, superseded.id, 2);
      let missing = { ...finished, id: randomUUID() };

      let refusal = await refused(runToken(finished), RUN_ROUTE);
      assert.strictEqual(refusal.kind, 'unauthenticated');
      assert.strictEqual(refusal.message, 'The automation run is not running');
      assert.strictEqual(
        refusal.requester.kind === 'run'
          ? refusal.requester.run.automationId
          : undefined,
        finished.automationId,
      );
      assert.strictEqual(refusal.effectiveUser, actsAs);

      let worded = descriptor('write', 'caller', {
        callers: 'run',
        messages: {
          run: {
            notRunning: {
              message: (why, state) =>
                `refused: ${why}${state ? `, ${state}` : ''}`,
              forbidden: true,
            },
          },
        },
      });
      let messages = [];
      for (let run of [finished, superseded, missing]) {
        let r = await refused(runToken(run), worded);
        assert.deepEqual(r.reason, { code: 'forbidden' });
        messages.push(r.message);
      }
      assert.deepEqual(messages, [
        'refused: not-running, complete',
        'refused: superseded, running',
        'refused: missing',
      ]);
    });

    test('a token naming another person than the run’s row is refused', async function (assert) {
      let run = await runningRun(person('runner'));
      let refusal = await refused(
        runToken(run, { actsAs: person('impostor') }),
        RUN_ROUTE,
      );
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.message, 'Token invalid');
    });

    test('a run whose person is no longer a direct writer is refused, and stopped, and its change reported', async function (assert) {
      let run = await runningRun(person('runner'), { writer: false });
      let reported: string[] = [];
      let outcome = await clear(
        runToken(run),
        RUN_ROUTE,
        { kind: 'caller' },
        'http',
        {
          ...clearedDepsFor(db, SERVER),
          reportRunChange: async (id) => {
            reported.push(id);
          },
        },
      );
      if (!isRefusal(outcome)) {
        throw new Error('expected a refusal');
      }
      assert.strictEqual(outcome.kind, 'final');
      assert.deepEqual(outcome.reason, { code: 'not-a-direct-writer' });
      assert.strictEqual(
        outcome.message,
        "The person this run acts as is not a direct writer of the automation's workspace, so the run has stopped",
      );
      assert.notStrictEqual(
        (await getAutomationRun(db, run.id))?.state,
        'running',
        'the run no longer runs',
      );
      assert.deepEqual(reported, [run.id]);
    });

    test('a run requester built without its token is refused', async function (assert) {
      let run = await runningRun(person('runner'));
      let { token: _token, ...bare } = runToken(run);
      let refusal = await refused(bare, RUN_ROUTE);
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.message, 'Token invalid');
    });
  });

  module('3. a secure session', function () {
    test('a route that needs one admits a live secure session, and records it', async function (assert) {
      let user = person('a');
      let id = await secureSessionRow(user);
      let clearance = await cleared_(
        session(user, { secureSession: id }),
        descriptor('read', 'caller', { requiresSecureSession: true }),
      );
      assert.deepEqual(clearance.secureSession, { id, client: 'cli' });
    });

    test('it refuses any other session, in the route’s words', async function (assert) {
      let user = person('a');
      let d = descriptor('read', 'caller', {
        requiresSecureSession: true,
        messages: { secureSession: 'sign in on the secure origin first' },
      });
      let expired = await secureSessionRow(user, { expired: true });
      let someoneElses = await secureSessionRow(person('b'));
      for (let [label, requester] of [
        ['none', session(user)],
        ['expired', session(user, { secureSession: expired })],
        ["another user's", session(user, { secureSession: someoneElses })],
        ['unknown', session(user, { secureSession: randomUUID() })],
        ['not an id', session(user, { secureSession: 'nope' })],
      ] as const) {
        let refusal = await refused(requester, d);
        assert.strictEqual(refusal.kind, 'final', label);
        assert.deepEqual(refusal.reason, { code: 'forbidden' }, label);
        assert.strictEqual(
          refusal.message,
          'sign in on the secure origin first',
          label,
        );
      }
    });

    test('a route that needs the secure window refuses a session signed in for the CLI', async function (assert) {
      let user = person('a');
      let d = descriptor('read', 'caller', {
        requiresSecureSession: true,
        secureSessionClient: 'window',
      });
      let window = await secureSessionRow(user, { client: 'window' });
      let clearance = await cleared_(
        session(user, { secureSession: window }),
        d,
      );
      assert.deepEqual(clearance.secureSession, {
        id: window,
        client: 'window',
      });
      let cli = await secureSessionRow(user, { client: 'cli' });
      let refusal = await refused(session(user, { secureSession: cli }), d);
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'forbidden' });
    });

    test('a route that needs none records none', async function (assert) {
      let user = person('a');
      let id = await secureSessionRow(user);
      let clearance = await cleared_(
        session(user, { secureSession: id }),
        descriptor('read', 'caller'),
      );
      assert.strictEqual(clearance.secureSession, undefined);
    });
  });

  module('4. the OAuth ceiling against the level', function () {
    test('a ceiling below the level is refused, naming the scopes that would reach it', async function (assert) {
      let user = person('a');
      let none = await refused(
        oauth(user, ['boxel:spend-credit']),
        descriptor('read', 'caller'),
      );
      assert.strictEqual(none.kind, 'final');
      assert.deepEqual(none.reason, {
        code: 'ceiling-exceeded',
        scope: ['boxel:spend-credit', 'boxel:read', 'boxel:write'],
      });
      assert.strictEqual(none.message, 'requires read, scopes allow nothing');
      assert.strictEqual(none.effectiveUser, user);

      let reader = await refused(
        oauth(user, ['boxel:read'], 'read'),
        descriptor('write', 'caller'),
      );
      assert.deepEqual(reader.reason, {
        code: 'ceiling-exceeded',
        scope: ['boxel:read', 'boxel:write'],
      });
      assert.strictEqual(reader.message, 'requires write, scopes allow read');
    });

    test('a tab held below what its scopes allow names no scope to sign in again for', async function (assert) {
      // A capture's tab reads only, whatever its grant holds: signing in
      // again could not help, as the realm's Clear words it.
      let user = person('a');
      let capture: Requester = {
        kind: 'user',
        bearer: user,
        via: 'tab',
        issuedAt: ISSUED_AT,
        oauth: {
          clientId: 'boxel-cli',
          scopes: ['boxel:read', 'boxel:write'],
          resourceScopes: BOXEL_API.scopes,
        },
        limits: { ceiling: 'read', tabPurpose: 'capture' },
      };
      let refusal = await refused(capture, descriptor('write', 'caller'));
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'ceiling-exceeded', scope: [] });
      assert.strictEqual(refusal.message, 'requires write, scopes allow read');
    });

    test('no scope administers', async function (assert) {
      let user = person('a');
      let refusal = await refused(
        oauth(user, ['boxel:read', 'boxel:write'], 'write'),
        descriptor('administer', 'caller'),
      );
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, {
        code: 'ceiling-exceeded',
        scope: [],
      });
    });

    test('a ceiling at or above the level is cleared', async function (assert) {
      let user = person('a');
      await cleared_(
        oauth(user, ['boxel:read'], 'read'),
        descriptor('read', 'caller'),
      );
      await cleared_(
        oauth(user, ['boxel:write'], 'write'),
        descriptor('write', 'caller'),
      );
      assert.ok(true);
    });

    test('a call that reaches no realm holds an OAuth caller to no ceiling', async function (assert) {
      let user = person('a');
      let spender = oauth(user, ['boxel:spend-credit']);
      let refusal = await refused(spender, descriptor('write', 'caller'));
      assert.strictEqual(refusal.reason.code, 'ceiling-exceeded');
      let clearance = await cleared_(
        spender,
        descriptor('write', 'caller', { reachesNoRealm: true }),
      );
      assert.strictEqual(clearance.effectiveUser, user);
    });
  });

  module('5. the target realm', function () {
    test('read and write are judged by the user’s own row, `*`, and `users` for a user with an account', async function (assert) {
      let user = person('a');
      let ownRead = await realm({ [user]: ['read'] });
      let ownWrite = await realm({ [user]: ['read', 'write'] });
      let everyone = await realm({ '*': ['read'] });
      let signedIn = await realm({ users: ['read', 'write'] });
      let none = await realm({ [person('owner')]: ['read', 'write'] });

      let read = descriptor('read', 'realm');
      let write = descriptor('write', 'realm');
      await cleared_(session(user), read, ownRead);
      await cleared_(session(user), write, ownWrite);
      await cleared_(session(user), read, everyone);

      let noAccount = await refused(session(user), read, signedIn);
      assert.strictEqual(noAccount.kind, 'insufficient', 'no account yet');
      await getOrCreateUser(db, user);
      let clearance = await cleared_(session(user), write, signedIn);
      assert.deepEqual(
        clearance.subject,
        {
          kind: 'realm',
          realm: signedIn.realm,
          registry: signedIn.registry,
          rows: { users: ['read', 'write'] },
          actions: ['read', 'write'],
        },
        'the subject carries the rows and what the caller may do there',
      );

      let refusal = await refused(session(user), write, ownRead);
      assert.strictEqual(refusal.kind, 'insufficient');
      assert.deepEqual(refusal.reason, { code: 'forbidden' });
      assert.strictEqual(
        refusal.message,
        `${user} does not have enough permission to write ${ownRead.realm}`,
      );
      assert.strictEqual(
        (await refused(session(user), read, none)).kind,
        'insufficient',
      );
    });

    test('administering takes a person’s own write row, and its refusal is final, in the route’s words', async function (assert) {
      let user = person('a');
      let own = await realm({ [user]: ['read', 'write'] });
      let shared = await realm({ users: ['read', 'write'], [user]: ['read'] });
      await getOrCreateUser(db, user);
      let d = descriptor('administer', 'realm', {
        messages: {
          forbidden: (caller) =>
            `${caller} does not have enough permission to delete this realm`,
        },
      });
      await cleared_(session(user), d, own);
      let refusal = await refused(session(user), d, shared);
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'forbidden' });
      assert.strictEqual(
        refusal.message,
        `${user} does not have enough permission to delete this realm`,
      );
    });

    test('a route that asks for administrators at read or write holds an OAuth caller to that level, and admits only administrators', async function (assert) {
      let user = person('a');
      let own = await realm({ [user]: ['read', 'write'] });
      let shared = await realm({ users: ['read', 'write'], [user]: ['read'] });
      await getOrCreateUser(db, user);
      let posture = {
        asAdministrator: true as const,
        messages: {
          forbidden: (caller: string) =>
            `${caller} does not have enough permission to manage the host URLs of this realm`,
        },
      };
      let read = descriptor('read', 'realm', posture);
      let write = descriptor('write', 'realm', posture);

      // `administer` refuses every OAuth caller; these don't.
      await cleared_(oauth(user, ['boxel:read'], 'read'), read, own);
      await cleared_(oauth(user, ['boxel:write'], 'write'), write, own);
      let reader = await refused(
        oauth(user, ['boxel:read'], 'read'),
        write,
        own,
      );
      assert.deepEqual(reader.reason, {
        code: 'ceiling-exceeded',
        scope: ['boxel:read', 'boxel:write'],
      });

      // Writing through the realm's `users` row doesn't administer it.
      for (let d of [read, write]) {
        let refusal = await refused(session(user), d, shared);
        assert.strictEqual(refusal.kind, 'final');
        assert.deepEqual(refusal.reason, { code: 'forbidden' });
        assert.strictEqual(
          refusal.message,
          `${user} does not have enough permission to manage the host URLs of this realm`,
        );
      }
    });

    test('a caller with no credential is refused in the route’s words', async function (assert) {
      let target = await realm({ [person('owner')]: ['read', 'write'] });
      let refusal = await refused(
        anonymousRequester(),
        descriptor('read', 'realm', {
          callers: 'user-or-anonymous',
          messages: {
            unauthenticated: (realmURL) =>
              `Authorization required for realm: ${realmURL}`,
          },
        }),
        target,
      );
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(
        refusal.message,
        `Authorization required for realm: ${target.realm}`,
      );
    });

    test('a bot administers only a realm in its own namespace', async function (assert) {
      let bot = '@aibot:localhost';
      let own = await realm(
        { [bot]: ['read', 'write'] },
        {
          path: `aibot/${uuidv4().slice(0, 8)}/`,
        },
      );
      let shared = await realm({ [bot]: ['read', 'write'] });
      let d = descriptor('administer', 'realm');
      await cleared_(session(bot), d, own);
      assert.strictEqual(
        (await refused(session(bot), d, shared)).kind,
        'final',
      );
    });

    test('a call in a person’s name takes a direct writer: no bot, no `users` row', async function (assert) {
      let user = person('a');
      let bot = '@aibot:localhost';
      let target = await realm({
        [user]: ['read', 'write'],
        [bot]: ['read', 'write'],
      });
      let byUsersRow = await realm({ users: ['read', 'write'] });
      await getOrCreateUser(db, user);
      let d = descriptor('write', 'realm', {
        asPerson: true,
        messages: {
          forbidden: (_caller, realmURL) =>
            `only a direct writer of ${realmURL} can drive its automations`,
        },
      });
      await cleared_(session(user), d, target);
      for (let [requester, at] of [
        [session(bot), target],
        [session(user), byUsersRow],
      ] as const) {
        let refusal = await refused(requester, d, at);
        assert.strictEqual(refusal.kind, 'insufficient');
        assert.strictEqual(
          refusal.message,
          `only a direct writer of ${at.realm} can drive its automations`,
        );
      }
    });
  });

  module('6. the archived seal', function () {
    test('an archived realm is recorded, and refused only where the route asks', async function (assert) {
      let user = person('a');
      let target = await realm(
        { [user]: ['read', 'write'] },
        { archived: true },
      );
      let unsealed = await cleared_(
        session(user),
        descriptor('read', 'realm'),
        target,
      );
      assert.true(realmSubject(unsealed).archived, 'recorded');

      let sealed = descriptor('write', 'realm', {
        refuseArchived: true,
        messages: { archived: (r) => `${r} is archived; restore it first` },
      });
      let refusal = await refused(session(user), sealed, target);
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'archived' });
      assert.strictEqual(
        refusal.message,
        `${target.realm} is archived; restore it first`,
      );

      await cleared_(
        session(user),
        descriptor('administer', 'realm', { refuseArchived: true }),
        target,
      );
      assert.ok(true, 'administering reaches an archived realm, to restore it');
    });

    test('a realm that is not archived records nothing', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read'] });
      let clearance = await cleared_(
        session(user),
        descriptor('read', 'realm', { refuseArchived: true }),
        target,
      );
      assert.false('archived' in realmSubject(clearance));
    });
  });

  module('5. several realms', function () {
    // A search's descriptor: open to callers with no credential, carrying a
    // realm the caller can't read, as `/_federated-search` declares it.
    let carry = descriptor('read', 'realms', {
      callers: 'user-or-anonymous',
      unreadableRealms: 'carry',
    });
    let refuse = descriptor('read', 'realms', {
      callers: 'user-or-anonymous',
    });

    async function realmURL(
      permissions: RealmPermissions,
      options?: { archived?: boolean },
    ) {
      return (await realm(permissions, options)).realm;
    }

    function realmsSubject(clearance: ServerClearance<Requester>) {
      if (clearance.subject.kind !== 'realms') {
        throw new Error(`not a realms subject: ${clearance.subject.kind}`);
      }
      return clearance.subject;
    }

    test('a user reads some, is scoped into others, and is served nothing from an archived one', async function (assert) {
      let user = person('a');
      let own = await realmURL({ [user]: ['read'] });
      let open = await realmURL({ '*': ['read'] });
      let closed = await realmURL({});
      let archived = await realmURL({ [user]: ['read'] }, { archived: true });
      let clearance = await cleared_(session(user), carry, {
        kind: 'realms',
        realms: [own, open, closed, archived],
      });
      let subject = realmsSubject(clearance);
      if ('anonymousPending' in subject) {
        throw new Error('a user is never left pending');
      }
      assert.deepEqual(subject.readable, [own, open]);
      assert.deepEqual(subject.scoped, [closed]);
      assert.deepEqual(subject.failed, [archived]);
      assert.strictEqual(clearance.effectiveUser, user);
      assert.strictEqual(clearance.level, 'read');
    });

    test('where the route refuses an unreadable realm, the user is refused as insufficient', async function (assert) {
      let user = person('a');
      let closed = await realmURL({});
      let refusal = await refused(session(user), refuse, {
        kind: 'realms',
        realms: [closed],
      });
      assert.strictEqual(refusal.kind, 'insufficient');
      assert.deepEqual(refusal.reason, { code: 'forbidden' });
      assert.strictEqual(
        refusal.message,
        `Insufficient permissions to read realms: ${closed}`,
      );
    });

    test('a credential bound to one realm is judged against the realms named, in the federated routes’ words', async function (assert) {
      let user = person('a');
      let own = await realmURL({ [user]: ['read'] });
      let other = await realmURL({ '*': ['read'] });
      let bound = session(user, { limits: { boundRealm: own } });
      await cleared_(bound, carry, { kind: 'realms', realms: [own] });
      let refusal = await refused(bound, carry, {
        kind: 'realms',
        realms: [own, other],
      });
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.message, 'Token invalid');
    });

    test('a delegated session reads the realm it is bound to, and is refused, never scoped, where its user no longer reads it', async function (assert) {
      let user = person('a');
      let own = await realmURL({ [user]: ['read'] });
      let delegated = (boundRealm: string) =>
        session(user, { via: 'delegated', limits: { boundRealm } });
      let clearance = await cleared_(delegated(own), carry, {
        kind: 'realms',
        realms: [own],
      });
      assert.deepEqual(realmsSubject(clearance).readable, [own]);

      let revoked = await realmURL({});
      let refusal = await refused(delegated(revoked), carry, {
        kind: 'realms',
        realms: [revoked],
      });
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.effectiveUser, user);
    });

    test('an OAuth caller whose scopes read nothing is refused at its ceiling; one that reads is judged as its user', async function (assert) {
      let user = person('a');
      let own = await realmURL({ [user]: ['read'] });
      let none = await refused(oauth(user, ['boxel:spend-credit']), carry, {
        kind: 'realms',
        realms: [own],
      });
      assert.strictEqual(none.reason.code, 'ceiling-exceeded');
      let reader = await cleared_(oauth(user, ['boxel:read'], 'read'), carry, {
        kind: 'realms',
        realms: [own],
      });
      assert.deepEqual(realmsSubject(reader).readable, [own]);
      assert.strictEqual(reader.transport, 'http');
    });

    test('a caller with no credential is left for the realms it can’t read to admit, asking no policy', async function (assert) {
      let open = await realmURL({ '*': ['read'] });
      let closed = await realmURL({});
      let archived = await realmURL({}, { archived: true });
      let clearance = await cleared_({ kind: 'anonymous' }, carry, {
        kind: 'realms',
        realms: [open, closed, archived],
      });
      let subject = realmsSubject(clearance);
      assert.ok('anonymousPending' in subject, 'admission is left pending');
      if ('anonymousPending' in subject) {
        assert.deepEqual(subject.readable, [open]);
        assert.deepEqual(subject.requiring, [closed, archived]);
        assert.deepEqual(
          subject.askable,
          [closed],
          'an archived realm is never asked',
        );
      }
      assert.strictEqual(clearance.effectiveUser, undefined);
    });

    test('a caller with no credential reads what anyone may read, and where the route refuses the rest, is told to authenticate', async function (assert) {
      let open = await realmURL({ '*': ['read'] });
      let closed = await realmURL({});
      let clearance = await cleared_({ kind: 'anonymous' }, carry, {
        kind: 'realms',
        realms: [open],
      });
      assert.deepEqual(realmsSubject(clearance).readable, [open]);
      let refusal = await refused({ kind: 'anonymous' }, refuse, {
        kind: 'realms',
        realms: [open, closed],
      });
      assert.strictEqual(refusal.kind, 'unauthenticated');
      assert.strictEqual(
        refusal.message,
        `Authorization required for realms: ${closed}`,
      );
    });

    test('a route for users refuses a caller with no credential before reading any realm', async function (assert) {
      let open = await realmURL({ '*': ['read'] });
      let refusal = await refused(
        { kind: 'anonymous' },
        descriptor('read', 'realms'),
        { kind: 'realms', realms: [open] },
      );
      assert.strictEqual(refusal.message, 'a token is required');
    });
  });

  module('serve and its target readers', function () {
    // A route served from a stub procedure, which answers what Clear gave
    // it: the subject it was cleared about.
    function app(
      d: ServerDescriptor,
      requester: Requester,
      readTarget: ServeCodec<Target, Answer, Requester>['target'],
      deps: ReturnType<typeof clearedDepsFor> = clearedDepsFor(db, SERVER),
      run: ProcedureRun<
        Target,
        Answer,
        ServerClearance<Requester>,
        unknown
      > = async (_input, clearance) => ({
        subject: clearance.subject.kind,
        realm:
          clearance.subject.kind === 'realm'
            ? clearance.subject.realm
            : undefined,
      }),
      failure: ServeCodec<Target, Answer, Requester>['failure'] | null = {
        answer: 'The answer could not be read. Try again.',
        log: 'read the answer',
      },
    ) {
      // The target the codec read is what Clear judges.
      let procedure: ServerProcedure<Target, Answer, ServerCallers, {}> =
        defineProcedure(d, run);
      let koa = new Koa();
      koa.use(async (ctxt, next) => {
        setRequester(ctxt, requester);
        await next();
      });
      koa.use(
        serve(procedure, deps, {
          target: readTarget,
          input: async () => callerTarget(),
          encode: async (ctxt, answer) => {
            ctxt.body = answer;
          },
          ...(failure ? { failure } : {}),
        }),
      );
      koa.silent = true;
      return supertest(koa.callback());
    }
    type Answer = { subject?: string; realm?: string };

    test('a cleared call runs the procedure under its clearance; a refused one is answered through the mapper', async function (assert) {
      let user = person('a');
      let d = descriptor('read', 'caller');
      let ok = await app(d, session(user), callerTarget).get('/');
      assert.strictEqual(ok.status, 200, ok.text);
      assert.deepEqual(ok.body, { subject: 'caller' });

      let no = await app(d, { kind: 'anonymous' }, callerTarget).get('/');
      assert.strictEqual(no.status, 401);
      assert.deepEqual(no.body, { errors: ['a token is required'] });
    });

    test('the realm reader normalises the URL, refuses a bad or unknown realm as the route’s 400 and 404, and hands Clear the registered realm', async function (assert) {
      let user = person('a');
      let target = await realm({ [user]: ['read'] });
      await query(db, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
        param(target.realm),
        `, 'source',`,
        param(`disk-${uuidv4()}`),
        `,`,
        param(user),
        `)`,
      ]);
      let d = descriptor('read', 'realm');
      let reader = realmTarget((ctxt) => ctxt.query.realm);
      let realmApp = (requester: Requester) =>
        app(
          d,
          requester,
          reader,
          clearedDepsFor(db, SERVER),
          async (_i, c) => ({
            subject: c.subject.kind,
            realm: c.subject.kind === 'realm' ? c.subject.realm : undefined,
          }),
        );

      let ok = await realmApp(session(user)).get(
        `/?realm=${encodeURIComponent(target.realm.replace(/\/$/, '') + '?x=1')}`,
      );
      assert.strictEqual(ok.status, 200, ok.text);
      assert.deepEqual(ok.body, { subject: 'realm', realm: target.realm });

      let bad = await realmApp(session(user)).get('/?realm=nope');
      assert.strictEqual(bad.status, 400);
      assert.deepEqual(bad.body, {
        errors: ['Invalid realm URL supplied: nope'],
      });

      let missing = `${SERVER}missing/${uuidv4()}/`;
      let notFound = await realmApp(session(user)).get(
        `/?realm=${encodeURIComponent(missing)}`,
      );
      assert.strictEqual(notFound.status, 404);
      assert.deepEqual(notFound.body, {
        errors: [`Realm not found: ${missing}`],
      });

      let stranger = await realmApp(session(person('b'))).get(
        `/?realm=${encodeURIComponent(target.realm)}`,
      );
      assert.strictEqual(stranger.status, 403, 'then Clear judges it');
    });

    test('a throw while clearing is answered 503 as a check that didn’t run, and logs the caller only by pseudonym', async function (assert) {
      // A database that can't be read, behind the realm's permission step.
      let unreadable = unreadableDb();
      let d = descriptor('read', 'realm');
      let user = person('a');
      let response: supertest.Response;
      let lines = await logLinesDuring(['realm-server'], async () => {
        response = await app(
          d,
          session(user),
          async () => ({
            kind: 'realm',
            realm: `${SERVER}unreadable/`,
            registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
          }),
          { ...clearedDepsFor(db, SERVER), dbAdapter: unreadable },
        ).get('/');
      });
      assert.strictEqual(response!.status, 503, response!.text);
      assert.deepEqual(response!.body, {
        errors: ['This request could not be checked. Try again.'],
      });
      assert.deepEqual(
        lines
          .filter((line) => line.level === 'error')
          .map((line) => line.message),
        [
          `could not clear ${d.name} for user ${pseudonym(user)}; the error is in Sentry`,
        ],
      );
    });

    test('a route with no failure wording lets a throw while clearing reach Koa, as the route’s other failures do', async function (assert) {
      let d = descriptor('read', 'realm');
      let response = await app(
        d,
        session(person('a')),
        async () => ({
          kind: 'realm',
          realm: `${SERVER}unreadable/`,
          registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
        }),
        { ...clearedDepsFor(db, SERVER), dbAdapter: unreadableDb() },
        undefined,
        null,
      ).get('/');
      assert.strictEqual(response.status, 500, response.text);
    });

    test('a throw while reading the target is answered 503 as Clear’s own', async function (assert) {
      // `realm_registry` can't be read while the realm the call names is
      // looked up, before Clear's own steps run.
      let d = descriptor('read', 'realm');
      let user = person('a');
      let response: supertest.Response;
      let lines = await logLinesDuring(['realm-server'], async () => {
        response = await app(
          d,
          session(user),
          realmTarget((ctxt) => ctxt.query.realm),
          { ...clearedDepsFor(db, SERVER), dbAdapter: unreadableDb() },
        ).get(`/?realm=${encodeURIComponent(`${SERVER}unreadable/`)}`);
      });
      assert.strictEqual(response!.status, 503, response!.text);
      assert.deepEqual(response!.body, {
        errors: ['This request could not be checked. Try again.'],
      });
      assert.deepEqual(
        lines
          .filter((line) => line.level === 'error')
          .map((line) => line.message),
        [
          `could not clear ${d.name} for user ${pseudonym(user)}; the error is in Sentry`,
        ],
      );
    });

    test('a throw in the work is answered 503 in the route’s own words, apart from Clear’s', async function (assert) {
      let d = descriptor('read', 'caller');
      let user = person('a');
      let response: supertest.Response;
      let lines = await logLinesDuring(['realm-server'], async () => {
        response = await app(
          d,
          session(user),
          callerTarget,
          clearedDepsFor(db, SERVER),
          async () => {
            throw new Error('the homeserver did not answer');
          },
        ).get('/');
      });
      assert.strictEqual(response!.status, 503, response!.text);
      assert.deepEqual(response!.body, {
        errors: ['The answer could not be read. Try again.'],
      });
      assert.deepEqual(
        lines
          .filter((line) => line.level === 'error')
          .map((line) => line.message),
        [
          `could not read the answer of user ${pseudonym(user)}; the error is in Sentry`,
        ],
      );
    });

    test('a failure the work words is answered with its own status and words, and not reported again', async function (assert) {
      let d = descriptor('read', 'caller');
      let user = person('a');
      for (let [status, statusText] of [
        [500, 'System Error'],
        [502, 'Bad Gateway'],
        [503, 'Service Unavailable'],
        [504, 'Gateway Timeout'],
        [507, 'Insufficient Storage'],
        [520, 'HTTP 520'],
      ] as const) {
        let response: supertest.Response;
        let lines = await logLinesDuring(['realm-server'], async () => {
          response = await app(
            d,
            session(user),
            callerTarget,
            clearedDepsFor(db, SERVER),
            async () => {
              throw new ProcedureFailure(status, `failed with ${status}`);
            },
          ).get('/');
        });
        assert.strictEqual(response!.status, status, response!.text);
        assert.strictEqual(
          (response! as unknown as { res: { statusMessage: string } }).res
            .statusMessage,
          statusText,
          `${status}: reason phrase`,
        );
        assert.deepEqual(
          response!.body,
          { errors: [`failed with ${status}`] },
          `${status}: body`,
        );
        assert.deepEqual(
          lines.filter((line) => line.level === 'error'),
          [],
          `${status}: nothing reported`,
        );
      }
    });

    test('a failure is a 5xx: any 5xx, and nothing else', async function (assert) {
      for (let status of [500, 504, 505, 507, 599]) {
        assert.strictEqual(
          new ProcedureFailure(status, 'failed').status,
          status,
          `${status} is a failure`,
        );
      }
      for (let status of [404, 499, 600, 500.5]) {
        assert.throws(
          () => new ProcedureFailure(status, 'failed'),
          /a procedure fails only with a 5xx status/,
          `${status} is no failure`,
        );
      }
    });
  });

  module('the refusal mapper', function () {
    async function answered(
      refusal: Parameters<typeof answerRefusal>[1],
      challenge = clearedDepsFor(db, SERVER).oauthResource?.challenge,
    ) {
      let koa = new Koa();
      koa.use(async (ctxt) => {
        await answerRefusal(ctxt, refusal, challenge);
      });
      return await supertest(koa.callback()).get('/');
    }

    function refusalWith(
      reason: Parameters<typeof answerRefusal>[1]['reason'],
      message = 'the message',
    ): Parameters<typeof answerRefusal>[1] {
      return {
        refusal: true,
        kind: 'final',
        reason,
        requester: { kind: 'anonymous' },
        message,
      };
    }

    test('authentication and permission refusals are the server’s 401 and 403, with the message', async function (assert) {
      let unauthenticated = await answered(
        refusalWith({ code: 'authentication-required' }),
      );
      assert.strictEqual(unauthenticated.status, 401);
      assert.deepEqual(unauthenticated.body, { errors: ['the message'] });
      for (let code of [
        'forbidden',
        'not-a-direct-writer',
        'run-write-not-staged',
        'archived',
      ] as const) {
        let response = await answered(refusalWith({ code }));
        assert.strictEqual(response.status, 403, code);
        assert.deepEqual(response.body, { errors: ['the message'] }, code);
      }
    });

    test('a workspace at an endpoint that exists is the server’s 400, with the message', async function (assert) {
      let response = await answered(
        refusalWith({
          code: 'already-exists',
          id: 'http://127.0.0.1:4444/mango/notes/',
        }),
      );
      assert.strictEqual(response.status, 400);
      assert.deepEqual(response.body, { errors: ['the message'] });
    });

    test('what the work refuses of the call is the server’s 409, 422 or 425, with the message', async function (assert) {
      for (let [code, status] of [
        ['conflict', 409],
        ['unprocessable', 422],
        ['too-early', 425],
      ] as const) {
        let response = await answered(refusalWith({ code }));
        assert.strictEqual(response.status, status, code);
        assert.deepEqual(response.body, { errors: ['the message'] }, code);
      }
    });

    test('a ceiling or scope refusal is the Boxel API’s 403 insufficient_scope, naming the scopes', async function (assert) {
      let challenge = clearedDepsFor(db, SERVER).oauthResource!.challenge;
      for (let code of ['ceiling-exceeded', 'insufficient-scope'] as const) {
        let response = await answered(
          refusalWith({ code, scope: ['boxel:read', 'boxel:write'] }),
        );
        assert.strictEqual(response.status, 403, code);
        assert.deepEqual(response.body, {
          error: 'insufficient_scope',
          scope: 'boxel:read boxel:write',
        });
        assert.strictEqual(
          response.headers['www-authenticate'],
          challenge({
            error: 'insufficient_scope',
            scope: ['boxel:read', 'boxel:write'],
          }),
        );
      }
    });

    test('a token refusal is 401 invalid_token, and one outside the header 400', async function (assert) {
      let challenge = clearedDepsFor(db, SERVER).oauthResource!.challenge;
      for (let code of [
        'token-refused',
        'route-not-mapped',
        'assume-user',
      ] as const) {
        let response = await answered(refusalWith({ code }));
        assert.strictEqual(response.status, 401, code);
        assert.deepEqual(response.body, { error: 'invalid_token' });
        assert.strictEqual(
          response.headers['www-authenticate'],
          challenge({ error: 'invalid_token' }),
        );
      }
      let elsewhere = await answered(
        refusalWith({ code: 'token-not-in-header' }),
      );
      assert.strictEqual(elsewhere.status, 400);
      assert.strictEqual(
        elsewhere.headers['www-authenticate'],
        'Bearer error="invalid_request"',
      );
      let tooLarge = await answered(
        refusalWith({ code: 'form-body-too-large' }),
      );
      assert.strictEqual(tooLarge.status, 413);
      assert.deepEqual(tooLarge.body, { error: 'invalid_request' });
    });

    test('a refusal only a realm makes is a wiring fault here', async function (assert) {
      let thrown: string[] = [];
      let koa = new Koa();
      koa.use(async (ctxt) => {
        for (let refusal of [
          refusalWith({ code: 'index-unavailable' }),
          refusalWith({ code: 'rate-limited', retryAfterSeconds: 5 }),
          refusalWith({ code: 'count-unavailable' }),
          refusalWith({ code: 'run-staged', id: 'http://127.0.0.1/realm/' }),
          disclose(refusalWith({ code: 'forbidden' }), { as: 'discovery' }),
        ]) {
          try {
            await answerRefusal(ctxt, refusal);
          } catch (e: any) {
            thrown.push(e.message);
          }
        }
        ctxt.status = 500;
      });
      await supertest(koa.callback()).get('/');
      assert.deepEqual(thrown, [
        'the realm server has no answer for a refusal of reason index-unavailable',
        'the realm server has no answer for a refusal of reason rate-limited',
        'the realm server has no answer for a refusal of reason count-unavailable',
        'the realm server has no answer for a refusal of reason run-staged',
        'the realm server has no answer for a refusal shown as discovery',
      ]);
    });

    test('an OAuth refusal with no challenge to word it is a wiring fault', async function (assert) {
      let koa = new Koa();
      let thrown: string | undefined;
      koa.use(async (ctxt) => {
        try {
          await answerRefusal(
            ctxt,
            refusalWith({ code: 'ceiling-exceeded', scope: [] }),
          );
        } catch (e: any) {
          thrown = e.message;
          ctxt.status = 500;
        }
      });
      await supertest(koa.callback()).get('/');
      assert.strictEqual(
        thrown,
        "an OAuth refusal (ceiling-exceeded) needs the resource's challenge to be worded",
      );
    });
  });
});

// A database every query to which throws.
function unreadableDb(): PgAdapter {
  return new Proxy(
    {},
    {
      get() {
        return () => {
          throw new Error('the database is down');
        };
      },
    },
  ) as unknown as PgAdapter;
}
