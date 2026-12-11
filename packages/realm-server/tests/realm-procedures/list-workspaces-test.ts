import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { getOrCreateUser, param, query } from '@cardstack/runtime-common';
import { admitsRoute } from '@cardstack/runtime-common/oauth-route-admission';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import {
  listWorkspaces,
  listWorkspacesDescriptor,
  type ListWorkspacesHost,
} from '../../realm-procedures/procedures/list-workspaces.ts';
import { requesterFromOAuthCaller } from '../../realm-procedures/requester.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { ensureMatrixAdminUser, setupDB } from '../helpers/index.ts';
import { executeProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { realmServerProcedures } from '../../realm-procedures/server.ts';
import {
  clearedDepsFor,
  listWorkspacesHost,
  realmsOf,
  registerListUser,
  setWorkspaceListOf,
  type ListUser,
} from '../helpers/workspace-list.ts';

// ============================================================================
// The caller's workspaces as a procedure: no server is mounted and no request
// is sent. The list itself lives in the user's Matrix account data, so the
// test homeserver is used; which of the list the caller can open is judged
// from the permission rows.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
// A workspace on another realm server: on the list, never reachable here.
const OTHER_WORKSPACE = 'https://elsewhere.example/someone/other/';
const ISSUED_AT = 1_700_000_000;

const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

function sessionOf(user: ListUser): UserRequester {
  return {
    kind: 'user',
    bearer: user.userId,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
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

  function host(): ListWorkspacesHost {
    return listWorkspacesHost(db);
  }

  // Through `executeProcedure`, as every caller calls it: Clear, then the
  // procedure, which admits nobody itself.
  async function outcomeFor(requester: Requester) {
    let server = realmServerProcedures<
      ReturnType<typeof clearedDepsFor> & ListWorkspacesHost,
      UserRequester
    >({
      ...clearedDepsFor(db, SERVER),
      ...host(),
    });
    let executed = await executeProcedure(
      listWorkspaces,
      {
        requester,
        target: { kind: 'caller' },
        input: async () => ({}),
        transport: 'http',
      },
      server.clear,
      server.host,
    );
    return isRefusal(executed) ? executed : executed.result;
  }

  async function listed(requester: Requester) {
    let outcome = await outcomeFor(requester);
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.kind}: ${outcome.message}`);
    }
    if (outcome === undefined) {
      throw new Error('this server keeps no list for the user');
    }
    return outcome;
  }

  async function refused(requester: Requester) {
    let outcome = await outcomeFor(requester);
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return outcome;
  }

  test('the descriptor asks a user at read, about nothing but the caller', function (assert) {
    assert.strictEqual(listWorkspacesDescriptor.name, 'listWorkspaces');
    assert.strictEqual(listWorkspacesDescriptor.level, 'read');
    assert.strictEqual(listWorkspacesDescriptor.target, 'caller');
    assert.deepEqual(listWorkspacesDescriptor.posture, { callers: 'user' });
  });

  // Clear refuses an OAuth caller with no ceiling at `read`. That never
  // happens through the route: every Boxel API token whose scopes map
  // `GET /_user-realms` holds a scope with a realm permission, so the
  // requester the server builds for it has a ceiling.
  test('every Boxel API token the route map admits has a ceiling', function (assert) {
    let names = BOXEL_API.scopes.map(({ name }) => name);
    let admitted = 0;
    for (let mask = 0; mask < 1 << names.length; mask++) {
      let scopes = names.filter((_, i) => mask & (1 << i));
      for (let method of ['GET', 'HEAD'] as const) {
        let route = { on: 'server' as const, method, path: '/_user-realms' };
        if (!admitsRoute(BOXEL_API.scopes, { scopes }, route).admitted) {
          continue;
        }
        admitted++;
        let requester = requesterFromOAuthCaller(
          {
            user: '@lee:localhost',
            userId: 'unused',
            grantId: 'unused',
            clientId: 'boxel-cli',
            scopes,
            grantCreatedAt: ISSUED_AT,
          },
          BOXEL_API,
        );
        assert.ok(
          requester.limits.ceiling,
          `${method} with ${scopes.join(' ') || 'no scope'}: a ceiling`,
        );
      }
    }
    assert.ok(admitted > 0, 'the route map admits some token');
  });

  test('answers the list as the account stores it, and the realms on it the caller can still open, with what they may do there', async function (assert) {
    let user = await registerListUser('proc-reach');
    // The `users` row admits only a user with a Boxel account here.
    await getOrCreateUser(db, user.userId);
    let { realm, grant, archive, owner } = realmsOf(
      db,
      `${SERVER}reach-${uuidv4()}`,
    );
    await grant('own', { [user.userId]: ['read', 'write', 'realm-owner'] });
    await grant('shared', { [user.userId]: ['read'] });
    await grant('public', { '*': ['read'] });
    await grant('signed-in', { users: ['read'] });
    // A published copy: its own permissions don't make it a workspace.
    await grant('published', { [user.userId]: ['read'] });
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url) VALUES (`,
      param(realm('published')),
      `, 'published',`,
      param(`published-${uuidv4()}`),
      `,`,
      param(owner),
      `,`,
      param(realm('own')),
      `)`,
    ]);
    // Revoked: the owner's row is all that is left.
    await grant('revoked', {});
    // Deleted: no rows at all, as deleting a realm leaves none.
    await grant('archived-own', { [user.userId]: ['read', 'write'] });
    await archive('archived-own');
    await grant('archived-shared', { [user.userId]: ['read'] });
    await archive('archived-shared');

    let stored = [
      realm('shared'),
      // Without its trailing slash, and twice.
      realm('own').replace(/\/$/, ''),
      realm('revoked'),
      realm('deleted'),
      realm('public'),
      realm('signed-in'),
      realm('published'),
      realm('archived-own'),
      realm('archived-shared'),
      realm('own'),
      OTHER_WORKSPACE,
    ];
    await setWorkspaceListOf(user, stored);

    let list = await listed(sessionOf(user));
    assert.deepEqual(list.realms, stored, 'the list as stored');
    assert.deepEqual(
      list.reachableRealms,
      [
        { url: realm('shared'), archived: false, actions: ['read'] },
        {
          url: realm('own'),
          archived: false,
          actions: ['read', 'write', 'realm-owner'],
        },
        { url: realm('public'), archived: false, actions: ['read'] },
        { url: realm('signed-in'), archived: false, actions: ['read'] },
        {
          url: realm('archived-own'),
          archived: true,
          actions: ['read', 'write'],
        },
      ],
      'only the realms the caller can open, in list order, archived ones only for a caller who can write them',
    );
  });

  test('a permission removed between two calls is gone on the second', async function (assert) {
    let user = await registerListUser('proc-revoke');
    let { realm, grant } = realmsOf(db, `${SERVER}revoke-${uuidv4()}`);
    await grant('kept', { [user.userId]: ['read'] });
    await grant('lost', { [user.userId]: ['read', 'write'] });
    await setWorkspaceListOf(user, [realm('kept'), realm('lost')]);

    let before = await listed(sessionOf(user));
    assert.deepEqual(
      before.reachableRealms.map(({ url }) => url),
      [realm('kept'), realm('lost')],
    );

    await query(db, [
      'DELETE FROM realm_user_permissions WHERE realm_url = ',
      param(realm('lost')),
      ' AND username = ',
      param(user.userId),
    ]);

    let after = await listed(sessionOf(user));
    assert.deepEqual(
      after.realms,
      [realm('kept'), realm('lost')],
      'the stored list still names it',
    );
    assert.deepEqual(
      after.reachableRealms.map(({ url }) => url),
      [realm('kept')],
      'but it is no longer reachable',
    );
  });

  test('a user this server keeps no list for gets no list, not a refusal', async function (assert) {
    let outcome = await outcomeFor({
      kind: 'user',
      bearer: `@someone-${uuidv4()}:elsewhere.example`,
      via: 'session',
      issuedAt: ISSUED_AT,
      limits: {},
    });
    assert.strictEqual(outcome, undefined);
  });

  test('an OAuth caller is answered as a session is, with each realm’s actions held to its ceiling', async function (assert) {
    let user = await registerListUser('proc-oauth');
    let { realm, grant } = realmsOf(db, `${SERVER}oauth-${uuidv4()}`);
    await grant('own', { [user.userId]: ['read', 'write', 'realm-owner'] });
    await grant('shared', { [user.userId]: ['read'] });
    await setWorkspaceListOf(user, [
      realm('own'),
      realm('shared'),
      OTHER_WORKSPACE,
    ]);
    let oauth = (
      scopes: string[],
      ceiling: 'read' | 'write',
    ): UserRequester => ({
      kind: 'user',
      bearer: user.userId,
      via: 'oauth',
      issuedAt: ISSUED_AT,
      oauth: {
        clientId: 'boxel-cli',
        scopes,
        resourceScopes: BOXEL_API.scopes,
      },
      limits: { ceiling },
    });

    let session = await listed(sessionOf(user));
    let reader = await listed(oauth(['boxel:read'], 'read'));
    let writer = await listed(oauth(['boxel:read', 'boxel:write'], 'write'));
    for (let list of [reader, writer]) {
      assert.deepEqual(list.realms, session.realms);
      assert.deepEqual(
        list.reachableRealms.map(({ url, archived }) => ({ url, archived })),
        session.reachableRealms.map(({ url, archived }) => ({
          url,
          archived,
        })),
        'the same realms are reachable',
      );
    }
    assert.deepEqual(
      session.reachableRealms.map(({ actions }) => actions),
      [['read', 'write', 'realm-owner'], ['read']],
    );
    assert.deepEqual(
      reader.reachableRealms.map(({ actions }) => actions),
      [['read'], ['read']],
      'a read ceiling reads only',
    );
    assert.deepEqual(
      writer.reachableRealms.map(({ actions }) => actions),
      [['read', 'write'], ['read']],
      'a write ceiling never administers',
    );
  });

  test('Clear refuses a delegated session and a credential bound to one realm, as the route does', async function (assert) {
    let user = await registerListUser('proc-bound');
    let { realm, grant } = realmsOf(db, `${SERVER}bound-${uuidv4()}`);
    await grant('own', { [user.userId]: ['read', 'write', 'realm-owner'] });
    await setWorkspaceListOf(user, [realm('own')]);

    let delegated = await refused({
      ...sessionOf(user),
      via: 'delegated',
      limits: { boundRealm: realm('own') },
    });
    let diagnostic = await refused({
      ...sessionOf(user),
      via: 'diagnostic',
      limits: { boundRealm: realm('own') },
    });
    for (let refusal of [delegated, diagnostic]) {
      assert.strictEqual(refusal.kind, 'final');
      assert.deepEqual(refusal.reason, { code: 'authentication-required' });
      assert.strictEqual(refusal.message, 'Token invalid');
      assert.strictEqual(refusal.effectiveUser, user.userId);
    }
    let unbound = await listed({ ...sessionOf(user), via: 'diagnostic' });
    assert.deepEqual(
      unbound.reachableRealms.map(({ url }) => url),
      [realm('own')],
      'a diagnostic session with no bound lists as a session does',
    );
  });

  test('Clear refuses a call that names nobody', async function (assert) {
    let refusal = await refused({ kind: 'anonymous' });
    assert.strictEqual(refusal.kind, 'unauthenticated');
    assert.deepEqual(refusal.reason, { code: 'authentication-required' });
    assert.strictEqual(refusal.message, 'a token is required');
    assert.strictEqual(refusal.effectiveUser, undefined);
  });

  test('Clear refuses an OAuth caller whose token reads no realm, naming the scopes that would', async function (assert) {
    let user = await registerListUser('proc-no-scope');
    let refusal = await refused({
      kind: 'user',
      bearer: user.userId,
      via: 'oauth',
      issuedAt: ISSUED_AT,
      oauth: {
        clientId: 'boxel-cli',
        scopes: ['boxel:spend-credit'],
        resourceScopes: BOXEL_API.scopes,
      },
      limits: {},
    });
    assert.strictEqual(refusal.kind, 'final');
    assert.deepEqual(refusal.reason, {
      code: 'ceiling-exceeded',
      scope: ['boxel:spend-credit', 'boxel:read', 'boxel:write'],
    });
    assert.strictEqual(refusal.effectiveUser, user.userId);
    assert.strictEqual(refusal.message, 'requires read, scopes allow nothing');
  });
});
