import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { getOrCreateUser, param, query } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import {
  isRealmRefusal,
  type RealmRefusal,
} from '@cardstack/mcp-server/src/realm-access';
import {
  realmAccessContract,
  type RealmAccessHarness,
  type WorkspaceSeed,
} from '@cardstack/mcp-server/src/realm-access-contract';
import { listWorkspacesTool } from '@cardstack/mcp-server/src/tools/list-workspaces';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import {
  bearerChallenge,
  resourcePath,
} from '../lib/oauth-provider/resource.ts';
import type { ListWorkspacesHost } from '../realm-procedures/procedures/list-workspaces.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import { ensureMatrixAdminUser, setupDB } from './helpers/index.ts';
import {
  listWorkspacesHost,
  realmsOf,
  registerListUser,
  setWorkspaceListOf,
} from './helpers/workspace-list.ts';

// ============================================================================
// The realm server's in-process `RealmAccess` (`lib/mcp-realm-access.ts`),
// held to the contract every implementation keeps
// (`@cardstack/mcp-server/src/realm-access-contract`), with no server
// mounted: the access is called as the connector's tools call it, with the
// requester the `/mcp` controller would build. Then what the contract can't
// reach: the procedure's refusals, which no token that reaches the tool can
// cause.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

function mcpHost(db: PgAdapter): ListWorkspacesHost {
  return {
    ...listWorkspacesHost(db, SERVER),
    oauthResource: {
      scopes: MCP.scopes,
      challenge: (options) => bearerChallenge(SERVER, MCP, options),
    },
  };
}

function oauthCaller(user: string, scopes: readonly string[]): OAuthCaller {
  return {
    user,
    userId: 'unused',
    grantId: 'unused',
    clientId: 'test-client',
    scopes,
    grantCreatedAt: ISSUED_AT,
  };
}

// The caller the `/mcp` handler hands a tool for a token of `user` with
// `scopes` (`handlers/handle-mcp.ts`).
function callerOf(
  user: string,
  scopes: readonly string[],
): RealmServerMcpCaller & { requester: UserRequester } {
  let caller = oauthCaller(user, scopes);
  return {
    scopes,
    oauthCaller: caller,
    requester: requesterFromOAuthCaller(caller, MCP),
  };
}

function refusalIn(outcome: unknown): RealmRefusal {
  if (!isRealmRefusal(outcome)) {
    throw new Error(`not refused: ${JSON.stringify(outcome)}`);
  }
  return outcome;
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  let harness: RealmAccessHarness<RealmServerMcpCaller> = {
    access: () => inProcessRealmAccess(mcpHost(db)),
    async userWith(seeds: readonly WorkspaceSeed[], { readOnly = false } = {}) {
      let user = await registerListUser('mcp-access');
      // The `users` row admits only a user with a Boxel account here.
      await getOrCreateUser(db, user.userId);
      for (let { url, permission, archived = false } of seeds) {
        let name = new URL(url).pathname.split('/').filter(Boolean).pop()!;
        let base = url.slice(0, url.length - `${name}/`.length - 1);
        let { grant, archive } = realmsOf(db, base);
        await grant(
          name,
          permission === 'write'
            ? { [user.userId]: ['read', 'write'] }
            : permission === 'read'
              ? { [user.userId]: ['read'] }
              : {},
        );
        if (archived) {
          await archive(name);
        }
      }
      await setWorkspaceListOf(
        user,
        seeds.map(({ url }) => url),
      );
      return callerOf(
        user.userId,
        readOnly ? ['boxel:read'] : ['boxel:read', 'boxel:write'],
      );
    },
    async removePermission(caller, url) {
      await query(db, [
        'DELETE FROM realm_user_permissions WHERE realm_url = ',
        param(url),
        ' AND username = ',
        param(caller.requester.kind === 'user' ? caller.requester.bearer : ''),
      ]);
    },
  };

  for (let [name, run] of Object.entries(
    realmAccessContract(harness, SERVER),
  )) {
    test(`contract: ${name}`, async function (assert) {
      await run(assert);
    });
  }

  // The procedure refuses a caller whose credential can't list, and the
  // access passes that on as the connector's code. None of these can reach
  // the tool: see the last test.
  test("refuses a connection whose scopes read no realm at the ceiling, naming the connector's code", async function (assert) {
    let user = await registerListUser('mcp-ceiling');
    let caller = callerOf(user.userId, []);
    assert.strictEqual(caller.requester.limits.ceiling, undefined);
    let outcome = refusalIn(
      await inProcessRealmAccess(mcpHost(db)).listWorkspaces({}, caller),
    );
    assert.strictEqual(outcome.refused, 'ceiling-exceeded');
    assert.strictEqual(
      outcome.message,
      'requires read, scopes allow nothing',
      "the procedure's wording",
    );
  });

  test('refuses a delegated session as a credential the realm cannot accept', async function (assert) {
    let user = await registerListUser('mcp-delegated');
    let caller = callerOf(user.userId, ['boxel:read']);
    let delegated: UserRequester = {
      ...caller.requester,
      via: 'delegated',
      limits: { boundRealm: `${SERVER}someone/else/` },
    };
    let outcome = refusalIn(
      await inProcessRealmAccess(mcpHost(db)).listWorkspaces(
        {},
        { ...caller, requester: delegated },
      ),
    );
    assert.strictEqual(outcome.refused, 'authentication-required');
    assert.strictEqual(outcome.message, 'Token invalid');
  });

  test('a user this server keeps no list for is refused not-found, as the route answers 404', async function (assert) {
    let caller = callerOf(`@someone-${uuidv4()}:elsewhere.example`, [
      'boxel:read',
    ]);
    let outcome = refusalIn(
      await inProcessRealmAccess(mcpHost(db)).listWorkspaces({}, caller),
    );
    assert.strictEqual(outcome.refused, 'not-found');
  });

  // The tool needs `boxel:read`, which carries a realm permission, so every
  // token the handler lets reach the tool has a ceiling, and the ceiling
  // refusal above never answers a tool call.
  test('every /mcp token holding the tool’s scope has a ceiling', function (assert) {
    assert.strictEqual(listWorkspacesTool.scope, 'boxel:read');
    let names = MCP.scopes.map(({ name }) => name);
    assert.ok(names.includes('boxel:read'), '/mcp has the scope');
    let checked = 0;
    for (let mask = 0; mask < 1 << names.length; mask++) {
      let scopes = names.filter((_, i) => mask & (1 << i));
      if (!scopes.includes(listWorkspacesTool.scope)) {
        continue;
      }
      checked++;
      assert.ok(
        callerOf('@mcp-scope-check:localhost', scopes).requester.limits.ceiling,
        `${scopes.join(' ')}: a ceiling`,
      );
    }
    assert.ok(checked > 0);
  });
});
