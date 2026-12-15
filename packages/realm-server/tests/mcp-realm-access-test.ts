import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { getOrCreateUser, param, query } from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  REFUSAL_REASON_CODES,
  type Refusal,
  type RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { disclose } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  OperationError,
  OperationErrorCode,
} from '@cardstack/runtime-common/card-operations';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import {
  isRealmRefusal,
  type RealmRefusal,
  type RealmRefusalCode,
} from '@cardstack/mcp-server/src/realm-access';
import {
  realmAccessContract,
  type RealmAccessHarness,
  type WorkspaceSeed,
} from '@cardstack/mcp-server/src/realm-access-contract';
import { listWorkspacesTool } from '@cardstack/mcp-server/src/tools/list-workspaces';
import {
  connectorRefusal,
  inProcessRealmAccess,
  type InProcessRealmAccessHost,
} from '../lib/mcp-realm-access.ts';
import {
  MCP_CHANNEL,
  type RealmServerMcpCaller,
} from '../lib/mcp-telemetry.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import {
  admitSearch,
  getSearchInFlight,
  getSearchRequestsInFlight,
  resetSearchAdmissionForTests,
  setSearchAdmissionForTests,
} from '../search-inflight.ts';
import {
  ensureMatrixAdminUser,
  realmSecretSeed,
  setupDB,
} from './helpers/index.ts';
import {
  inProcessHostFor,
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

// No realm is mounted here, so no URL names one: a call that names a realm
// is not found.
function mcpHost(db: PgAdapter): InProcessRealmAccessHost {
  return inProcessHostFor(db, SERVER, async () => undefined);
}

function oauthCaller(user: string, scopes: readonly string[]): OAuthCaller {
  return {
    user,
    userId: uuidv4(),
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

// A refusal as a procedure returns one, for the mapping alone.
function refusalWith(reason: RefusalReason): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester: callerOf('@mcp-mapping:localhost', ['boxel:read']).requester,
    message: reason.code === 'archived' ? 'the realm is archived' : reason.code,
  };
}

function operationError(
  status: number,
  code: OperationErrorCode,
): OperationError {
  return { status, code, title: code, detail: `refused: ${code}` };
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
    served: ['listDirectory', 'searchCards', 'searchEntries', 'indexingErrors'],
    async userWith(seeds: readonly WorkspaceSeed[], { readOnly = false } = {}) {
      let user = await registerListUser('mcp-access');
      // The `users` row admits only a user with a Boxel account here.
      await getOrCreateUser(db, user.userId);
      for (let { url, permission, archived = false } of seeds) {
        let name = new URL(url).pathname.split('/').filter(Boolean).pop()!;
        let base = url.slice(0, url.length - `${name}/`.length - 1);
        let { grant, archive } = realmsOf(db, base);
        // A search names only a realm this server is registered as.
        await query(db, [
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
          param(url),
          `, 'source', `,
          param(`test/${uuidv4()}`),
          `, 'test-owner') ON CONFLICT (url) DO NOTHING`,
        ]);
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

  // A directory names a URL, which the access first looks up among the realms
  // this server serves. Nothing is mounted here, so every URL is one no
  // realm holds; the answers a realm gives are `clear-test.ts`'s ('listing a
  // directory through /mcp').
  test('a directory no realm on this server holds is not found, and a URL that is none is invalid', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db));
    let caller = callerOf('@mcp-directory:localhost', ['boxel:read']);
    let offServer = refusalIn(
      await access.listDirectory(
        { url: 'http://127.0.0.1:4444/no-such-realm/' },
        caller,
      ),
    );
    assert.strictEqual(offServer.refused, 'not-found');
    let notAURL = refusalIn(
      await access.listDirectory({ url: 'not a url' }, caller),
    );
    assert.strictEqual(notAURL.refused, 'invalid-input');
  });

  // A workspace's indexing errors name its URL, looked up the same way; the
  // answers a realm gives are `clear-test.ts`'s ('reading indexing errors
  // through /mcp'). The filter to one write is not served, whatever the
  // workspace.
  test('indexing errors of a workspace no realm on this server holds are not found, a URL that is none is invalid, and a filter is not implemented', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db));
    let caller = callerOf('@mcp-indexing-errors:localhost', ['boxel:read']);
    let realm = 'http://127.0.0.1:4444/no-such-realm/';
    let offServer = refusalIn(await access.indexingErrors({ realm }, caller));
    assert.strictEqual(offServer.refused, 'not-found');
    let notAURL = refusalIn(
      await access.indexingErrors({ realm: 'not a url' }, caller),
    );
    assert.strictEqual(notAURL.refused, 'invalid-input');
    for (let filter of [
      { touchedBy: 'client-request-1' },
      { waitMs: 1000 },
      { touchedBy: 'client-request-1', waitMs: 1000 },
    ]) {
      let filtered = refusalIn(
        await access.indexingErrors({ realm, ...filter }, caller),
      );
      assert.strictEqual(
        filtered.refused,
        'not-implemented',
        `${JSON.stringify(filter)} is not implemented`,
      );
    }
  });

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
  // A row that grants `write` without `read` is reachable to the route, with
  // the one action. The realm refuses to grant it, and the connection can't
  // read there under any ceiling, so it is not a workspace of the connection.
  test('a realm the connection may not read is left out, under any ceiling', async function (assert) {
    let user = await registerListUser('mcp-write-only');
    await getOrCreateUser(db, user.userId);
    let { realm, grant } = realmsOf(db, `${SERVER}w${uuidv4()}`);
    await grant('scratch', { [user.userId]: ['write'] });
    await setWorkspaceListOf(user, [realm('scratch')]);
    let access = inProcessRealmAccess(mcpHost(db));
    assert.deepEqual(
      await access.listWorkspaces({}, callerOf(user.userId, ['boxel:read'])),
      { workspaces: [] },
      'a read token: nothing to do there, so not listed',
    );
    assert.deepEqual(
      await access.listWorkspaces(
        {},
        callerOf(user.userId, ['boxel:read', 'boxel:write']),
      ),
      { workspaces: [] },
      'a write token: it may write there but not read, so not listed',
    );
  });

  // The route answers a list it could not read (the homeserver did not
  // answer) with a 503 and a generic message, and reports the cause. The
  // access answers `unavailable` the same way, so neither the client nor the
  // model sees the homeserver's text.
  test('a workspace list the homeserver did not answer is refused unavailable, without the error’s text', async function (assert) {
    let user = await registerListUser('mcp-unavailable');
    await getOrCreateUser(db, user.userId);
    let unreachable = new MatrixClient({
      matrixURL: new URL('http://127.0.0.1:1/'),
      serverName: 'localhost',
      username: 'unused',
      seed: realmSecretSeed,
    });
    let access = inProcessRealmAccess({
      ...mcpHost(db),
      matrixClient: unreachable,
    });
    let caller = callerOf(user.userId, ['boxel:read']);
    let answer: unknown;
    let lines = await logLinesDuring([MCP_CHANNEL], async () => {
      answer = await access.listWorkspaces({}, caller);
    });
    let refusal = refusalIn(
      answer as Awaited<ReturnType<typeof access.listWorkspaces>>,
    );
    assert.strictEqual(refusal.refused, 'unavailable');
    assert.strictEqual(
      refusal.message,
      'Your workspace list could not be read. Try again.',
    );
    let logged = lines.map(({ message }) => message).join('\n');
    assert.true(
      logged.includes(pseudonym(caller.oauthCaller.userId)),
      'the failure is logged, naming the user by pseudonym',
    );
    assert.false(
      logged.includes(user.userId),
      'the log line holds no Matrix ID',
    );
    assert.false(
      logged.includes('127.0.0.1:1'),
      'and none of the error’s text',
    );
  });

  // The one mapping every call the access serves names its refusals by:
  // each reason the procedures can give, and each mask Disclose puts on one,
  // to the connector's code.
  test('names every procedure refusal by the connector’s code', function (assert) {
    let expected: Record<RefusalReason['code'], RealmRefusalCode> = {
      'authentication-required': 'authentication-required',
      'token-refused': 'authentication-required',
      'token-not-in-header': 'invalid-input',
      'form-body-too-large': 'invalid-input',
      forbidden: 'forbidden',
      'not-a-direct-writer': 'forbidden',
      'route-not-mapped': 'forbidden',
      'insufficient-scope': 'forbidden',
      'assume-user': 'forbidden',
      archived: 'archived',
      'ceiling-exceeded': 'ceiling-exceeded',
      'invalid-input': 'invalid-input',
      'not-found': 'not-found',
      conflict: 'version-conflict',
      unprocessable: 'invalid-input',
      'too-early': 'unavailable',
      'run-staged': 'invalid-input',
      'index-unavailable': 'unavailable',
      'rate-limited': 'rate-limited',
      'count-unavailable': 'unavailable',
      'operation-refused': 'not-found',
      'invalid-query': 'invalid-input',
    };
    for (let code of REFUSAL_REASON_CODES) {
      let reason = (
        code === 'insufficient-scope' || code === 'ceiling-exceeded'
          ? { code, scope: ['boxel:write'] }
          : code === 'rate-limited'
            ? { code, retryAfterSeconds: 5 }
            : code === 'operation-refused'
              ? { code, error: operationError(404, 'unknown-operation') }
              : code === 'run-staged'
                ? { code, id: 'http://127.0.0.1:4444/realm/_indexing-errors' }
                : { code }
      ) as RefusalReason;
      assert.strictEqual(
        connectorRefusal(refusalWith(reason)).refused,
        expected[code],
        code,
      );
    }
    // A named query's own refusal is named by the status it is answered
    // with, as HTTP answers it.
    for (let [status, code, refused] of [
      [400, 'invalid-params', 'invalid-input'],
      [401, 'actor-required', 'authentication-required'],
      [404, 'unknown-operation', 'not-found'],
    ] as const) {
      assert.strictEqual(
        connectorRefusal(
          refusalWith({
            code: 'operation-refused',
            error: operationError(status, code),
          }),
        ).refused,
        refused,
        `operation-refused at ${status}`,
      );
    }
    assert.strictEqual(
      connectorRefusal(refusalWith({ code: 'archived' })).message,
      'the realm is archived',
      'the message is the procedure’s',
    );
  });

  // A masked refusal tells the connector what it tells a route's caller,
  // and no more: not the reason or the message of the decision it masks.
  test('names a refusal Disclose masked by its mask, in its words', function (assert) {
    let hidden = 'http://realm.test/private/hidden.json';
    for (let reason of [
      { code: 'forbidden' },
      { code: 'authentication-required' },
    ] as RefusalReason[]) {
      assert.deepEqual(
        connectorRefusal(
          disclose(refusalWith(reason), { as: 'not-found', id: hidden }),
        ),
        { refused: 'not-found', message: `Could not find ${hidden}` },
        `${reason.code} shown as not-found`,
      );
      assert.deepEqual(
        connectorRefusal(disclose(refusalWith(reason), { as: 'sign-in' })),
        {
          refused: 'authentication-required',
          message: 'Missing Authorization header',
        },
        `${reason.code} shown as sign-in`,
      );
    }
  });

  // A search through /mcp holds a slot of the search admission gate while
  // it runs, as the route's search does, so with none free it is shed.
  test('a search takes a slot under the search ceiling, and a shed is unavailable', async function (assert) {
    let url = `${SERVER}shed-${uuidv4()}/workspace/`;
    let caller = await harness.userWith([{ url, permission: 'read' }]);
    let access = inProcessRealmAccess(mcpHost(db));
    let searches = {
      searchCards: () =>
        access.searchCards({ query: {}, realms: [url] }, caller),
      searchEntries: () =>
        access.searchEntries({ query: {}, realms: [url] }, caller),
    };
    setSearchAdmissionForTests({ limit: 1, waitMs: 10 });
    let held = await admitSearch();
    try {
      assert.ok(held, 'the test holds the only slot');
      for (let [call, search] of Object.entries(searches)) {
        let shed = refusalIn(await search());
        assert.strictEqual(shed.refused, 'unavailable', `${call} is shed`);
        assert.ok(
          shed.message.includes('concurrent searches'),
          `${call}'s refusal says why: ${shed.message}`,
        );
      }
      held!();
      held = null;
      for (let [call, search] of Object.entries(searches)) {
        let served = await search();
        assert.notOk(isRealmRefusal(served), JSON.stringify(served));
        assert.strictEqual(
          getSearchInFlight(),
          0,
          `${call} hands its slot back`,
        );
        assert.strictEqual(
          getSearchRequestsInFlight(),
          0,
          `${call} ends its request`,
        );
      }
    } finally {
      held?.();
      resetSearchAdmissionForTests();
    }
  });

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
