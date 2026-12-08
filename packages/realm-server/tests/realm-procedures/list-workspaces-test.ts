import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  getOrCreateUser,
  insertPermissions,
  param,
  query,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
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
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import {
  ensureMatrixAdminUser,
  matrixURL,
  realmSecretSeed,
  setupDB,
} from '../helpers/index.ts';
import {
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
const OWNER = '@someone-else:localhost';
const ISSUED_AT = 1_700_000_000;

const BOXEL_API_SCOPES = boxelApiResource(buildRegistry(SERVER), SERVER).scopes;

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
    return {
      dbAdapter: db,
      matrixClient: new MatrixClient({
        matrixURL,
        serverName: 'localhost',
        username: 'unused',
        seed: realmSecretSeed,
      }),
      oauthScopes: BOXEL_API_SCOPES,
    };
  }

  async function listed(requester: Requester) {
    let outcome = await listWorkspaces({}, requester, host());
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.kind}: ${outcome.message}`);
    }
    if (outcome === undefined) {
      throw new Error('this server keeps no list for the user');
    }
    return outcome;
  }

  async function refused(requester: Requester) {
    let outcome = await listWorkspaces({}, requester, host());
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return outcome;
  }

  // Realms under one base, each with the owner's row and `permissions`.
  function realmsOf(base: string) {
    let realm = (name: string) => `${base}/${name}/`;
    let grant = (name: string, permissions: RealmPermissions) =>
      insertPermissions(db, new URL(realm(name)), {
        [OWNER]: ['read', 'write', 'realm-owner'],
        ...permissions,
      });
    let archive = (name: string) =>
      query(db, [
        'INSERT INTO realm_metadata (url, archived_at) VALUES (',
        param(realm(name)),
        ', NOW())',
      ]);
    return { realm, grant, archive };
  }

  test('the descriptor asks at read', function (assert) {
    assert.strictEqual(listWorkspacesDescriptor.name, 'listWorkspaces');
    assert.strictEqual(listWorkspacesDescriptor.level, 'read');
  });

  test('answers the list as the account stores it, and the realms on it the caller can still open, with what they may do there', async function (assert) {
    let user = await registerListUser('proc-reach');
    // The `users` row admits only a user with a Boxel account here.
    await getOrCreateUser(db, user.userId);
    let { realm, grant, archive } = realmsOf(`${SERVER}reach-${uuidv4()}`);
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
      param(OWNER),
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
    let { realm, grant } = realmsOf(`${SERVER}revoke-${uuidv4()}`);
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
    let outcome = await listWorkspaces(
      {},
      {
        kind: 'user',
        bearer: `@someone-${uuidv4()}:elsewhere.example`,
        via: 'session',
        issuedAt: ISSUED_AT,
        limits: {},
      },
      host(),
    );
    assert.strictEqual(outcome, undefined);
  });

  test('an OAuth caller is answered as a session is', async function (assert) {
    let user = await registerListUser('proc-oauth');
    let { realm, grant } = realmsOf(`${SERVER}oauth-${uuidv4()}`);
    await grant('own', { [user.userId]: ['read', 'write', 'realm-owner'] });
    await setWorkspaceListOf(user, [realm('own'), OTHER_WORKSPACE]);

    let list = await listed({
      kind: 'user',
      bearer: user.userId,
      via: 'oauth',
      issuedAt: ISSUED_AT,
      oauth: { clientId: 'boxel-cli', scopes: ['boxel:read'] },
      limits: { ceiling: 'read' },
    });
    assert.deepEqual(list, await listed(sessionOf(user)));
    assert.deepEqual(
      list.reachableRealms.map(({ url }) => url),
      [realm('own')],
    );
  });

  test('refuses a call that names nobody', async function (assert) {
    let refusal = await refused({ kind: 'anonymous' });
    assert.strictEqual(refusal.kind, 'unauthenticated');
    assert.deepEqual(refusal.reason, { code: 'authentication-required' });
    assert.strictEqual(refusal.message, 'a token is required');
    assert.strictEqual(refusal.effectiveUser, undefined);
  });

  test('refuses an OAuth caller whose token reads no realm, naming the scopes that would', async function (assert) {
    let user = await registerListUser('proc-no-scope');
    let refusal = await refused({
      kind: 'user',
      bearer: user.userId,
      via: 'oauth',
      issuedAt: ISSUED_AT,
      oauth: { clientId: 'boxel-cli', scopes: ['boxel:spend-credit'] },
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
