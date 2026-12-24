import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import supertest from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import {
  getOrCreateUser,
  param,
  query,
  rri,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { PolicyGateStats } from '@cardstack/runtime-common/card-operations/gate';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import type { PgAdapter } from '@cardstack/postgres';
import { MCP_TOOLS } from '@cardstack/mcp-server/src/tools';
import { READ_CARD_TOOL_NAME } from '@cardstack/mcp-server/src/tools/read-card';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
import { CREATE_FILES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-files';
import {
  isRealmRefusal,
  type Capabilities,
} from '@cardstack/mcp-server/src/realm-access';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import { revokeUserSessionsAndOAuthGrants } from '../lib/oauth-provider/grants.ts';
import {
  DEVICE_SWEEP_DELAY_MS,
  runDueDeviceSweeps,
} from '../lib/secure-session.ts';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import {
  closeServer,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
  testPort,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import {
  mintOAuthToken,
  revokeOAuthToken,
} from './helpers/oauth-provider-flow.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// What a `/mcp` connection may read, end to end: a realm server with the
// OAuth provider on, three realms, and `POST /mcp` with tokens as the provider
// stores them. Each realm admits the app's user by a different road: one they
// own, one anyone may read and write (`*`), and one whose ACL lists them
// nowhere and whose policy grants them read and update. A connection reads
// what its user may read on each, never more than its scopes or its user's
// permission allow, and loses it on the next call once either is taken away.
// The policy gate's counters show when the policy was asked.
//
// What the same tokens are refused on every realm and realm-server route
// outside `/mcp` is `oauth-provider-boxel-api-test.ts`'s.
// ============================================================================

const ORIGIN = `http://127.0.0.1:${testPort(4444)}`;
const HOST = new URL(ORIGIN).host;
const MCP_URL = `${ORIGIN}${MCP_RESOURCE_PATH}`;
const APP_USER = '@mcp-read-app-user:localhost';
const OWNER = '@mcp-read-owner:localhost';
// Listed by no realm's ACL and granted nothing by the policy.
const STRANGER = '@mcp-read-stranger:localhost';

type Kind = 'owned' | 'open' | 'policy';
const KINDS: Kind[] = ['owned', 'open', 'policy'];

const MCP = buildRegistry(ORIGIN).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const READ_TOOLS = MCP_TOOLS.filter(({ scope }) => scope === 'boxel:read').map(
  ({ definition }) => definition.name,
);
const WRITE_TOOLS = MCP_TOOLS.filter(
  ({ scope }) => scope === 'boxel:write',
).map(({ definition }) => definition.name);

// The challenge a refusal for want of `boxel:write` carries.
const INSUFFICIENT_SCOPE_CHALLENGE = `Bearer error="insufficient_scope", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="boxel:read boxel:write"`;
const INVALID_TOKEN_CHALLENGE = `Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="boxel:read boxel:write"`;

function realmURLOf(kind: Kind): string {
  return `${ORIGIN}/${kind}/`;
}

function cardURLOf(kind: Kind): string {
  return `${realmURLOf(kind)}person-1`;
}

const PERSON_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Person extends CardDef {
    @field firstName = contains(StringField);
  }
`;

const PERSON_CARD = JSON.stringify({
  data: {
    type: 'card',
    attributes: { firstName: 'Mango' },
    meta: { adoptsFrom: { module: './person', name: 'Person' } },
  },
});

// The policy realm's policy: the app's user, whom its ACL lists nowhere, may
// read its people and update them, and nothing more.
function policyCard(realmURL: string) {
  let targetType = { module: `${realmURL}person`, name: 'Person' };
  let mayAct = `actor() == "${APP_USER}"`;
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        rules: [
          {
            targetType,
            grants: [
              { operation: 'read', where: mayAct },
              { operation: 'readSource', where: mayAct },
              { operation: 'update', where: mayAct },
            ],
          },
        ],
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/catalog/realm-policy/realm-policy'),
          name: 'RealmPolicy',
        },
      },
    },
  });
}

function permissionsOf(kind: Kind): RealmPermissions {
  let owner: RealmPermissions = { [OWNER]: ['read', 'write', 'realm-owner'] };
  switch (kind) {
    case 'owned':
      return { ...owner, [APP_USER]: ['read', 'write', 'realm-owner'] };
    case 'open':
      return { ...owner, '*': ['read', 'write'] };
    case 'policy':
      return owner;
  }
}

function fileSystemOf(kind: Kind): Record<string, string> {
  let realmURL = realmURLOf(kind);
  return {
    'realm.json': realmConfigCardJSON({
      name: `MCP read ${kind}`,
      ...(kind === 'policy' ? { policy: `${realmURL}policies/realm` } : {}),
    }),
    'person.gts': PERSON_MODULE,
    'person-1.json': PERSON_CARD,
    ...(kind === 'policy'
      ? { 'policies/realm.json': policyCard(realmURL) }
      : {}),
  };
}

interface Started {
  server: Server;
  realms: Record<Kind, Realm>;
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, any>;
}

module(basename(import.meta.filename), function (hooks) {
  setupCatalogTestSubset(hooks);
  let started: Started | undefined;
  let dbAdapter: PgAdapter;

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }): Promise<Started> {
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_mcp_read_refusals'),
      realms: KINDS.map((kind) => ({
        realmURL: new URL(realmURLOf(kind)),
        fileSystem: fileSystemOf(kind),
        permissions: permissionsOf(kind),
      })),
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      secureOriginURL: testOAuthSecureOriginURL,
      clientAddress: { trustedProxyHops: 0, infraAddresses: [] },
      oauthProvider: testOAuthProviderConfig(),
    });
    let realms = Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        result.realms.find((realm) => realm.url === realmURLOf(kind))!,
      ]),
    ) as Record<Kind, Realm>;
    return { server: result.testRealmHttpServer, realms };
  }

  async function stop(built: Started | undefined) {
    if (!built) {
      return;
    }
    for (let realm of Object.values(built.realms)) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(built.server);
    resetCatalogRealms();
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => stop(built);
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (db, publisher, runner) => {
      dbAdapter = db;
      started = await start({ dbAdapter: db, publisher, runner });
    },
    afterEach: async () => {
      await stop(started);
      started = undefined;
    },
  });

  // A `/mcp` token for `user` with `scope`, as the provider stores one, on a
  // grant of its own made by the `boxel-cli` client.
  async function tokenFor(user: string, scope: string) {
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, user);
    return await mintOAuthToken(dbAdapter, {
      userId,
      resource: MCP_URL,
      scope,
    });
  }

  // One JSON-RPC request to `/mcp`, as an MCP client sends it, on the
  // issuer's host.
  function rpc(
    token: string,
    method: string,
    params: Record<string, unknown> = {},
  ) {
    return supertest(started!.server)
      .post(MCP_RESOURCE_PATH)
      .set('Host', HOST)
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .set('MCP-Protocol-Version', '2025-06-18')
      .set('Authorization', `Bearer ${token}`)
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  }

  function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ) {
    return rpc(token, 'tools/call', { name, arguments: args });
  }

  async function readCard(token: string, kind: Kind): Promise<ToolAnswer> {
    let response = await callTool(token, READ_CARD_TOOL_NAME, {
      url: cardURLOf(kind),
    });
    if (response.status !== 200) {
      throw new Error(
        `boxel_read_card answered ${response.status}: ${response.text}`,
      );
    }
    return response.body.result as ToolAnswer;
  }

  // What a read the realm admitted answered: the card's name and what the
  // connection may do to it.
  function readOf(answer: ToolAnswer) {
    return {
      isError: answer.isError ?? false,
      firstName: answer.structuredContent?.attributes?.firstName,
      can: answer.structuredContent?.can,
    };
  }

  function gateStats(kind: Kind): PolicyGateStats {
    return started!.realms[kind].__testOnlyPolicyGateStats();
  }

  // The counters the policy gate moves when it is asked: loading a policy and
  // evaluating a grant's predicate.
  function consulted(kind: Kind) {
    let stats = gateStats(kind);
    return {
      policyLoads: stats.policyLoads,
      predicateEvaluations: stats.predicateEvaluations,
    };
  }

  // The caller the `/mcp` handler hands a tool for a token of `user` with
  // `scopes`, and the server's in-process realm access it reaches realms
  // through: the seam below the handler, where nothing checks a tool's
  // scope.
  function seam(user: string, scopes: readonly string[]) {
    let oauthCaller: OAuthCaller = {
      user,
      userId: uuidv4(),
      grantId: uuidv4(),
      clientId: 'test-client',
      scopes,
      grantCreatedAt: Math.floor(Date.now() / 1000),
    };
    let caller: RealmServerMcpCaller = {
      scopes,
      oauthCaller,
      requester: requesterFromOAuthCaller(oauthCaller, MCP),
    };
    let access = inProcessRealmAccess(
      inProcessHostFor(dbAdapter, ORIGIN, async (url) =>
        Object.values(started!.realms).find((realm) =>
          String(url).startsWith(realm.url),
        ),
      ),
    );
    return { caller, access };
  }

  module('a boxel:read connection (§8.3 test 2)', function () {
    test('is listed every read tool and no write tool', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      let response = await rpc(token, 'tools/list');
      assert.strictEqual(response.status, 200, response.text);
      let listed = (response.body.result.tools as { name: string }[]).map(
        ({ name }) => name,
      );
      assert.deepEqual(listed, READ_TOOLS, 'exactly the boxel:read tools');
      assert.true(WRITE_TOOLS.length > 0, 'the server serves write tools');
      assert.deepEqual(
        WRITE_TOOLS.filter((name) => listed.includes(name)),
        [],
        'none of them is listed',
      );
    });

    test('is answered 403 insufficient_scope for every write tool, which never runs', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      // The policy realm's is the only policy there is to ask.
      let before = consulted('policy');
      for (let name of WRITE_TOOLS) {
        let response = await callTool(
          token,
          name,
          name === CREATE_FILES_TOOL_NAME
            ? {
                workspace: realmURLOf('owned'),
                files: [{ path: 'notes.md', content: '# Written' }],
              }
            : {},
        );
        assert.strictEqual(response.status, 403, `${name}: ${response.text}`);
        assert.strictEqual(
          response.headers['www-authenticate'],
          INSUFFICIENT_SCOPE_CHALLENGE,
          `${name}: the challenge names the scope held and the one it needs`,
        );
        assert.deepEqual(response.body, { error: 'insufficient_scope' }, name);
      }
      let fetched = (
        await callTool(token, FETCH_TOOL_NAME, {
          id: `${realmURLOf('owned')}notes.md`,
        })
      ).body.result as ToolAnswer;
      assert.strictEqual(
        fetched.structuredContent?.refused,
        'not-found',
        'the file the refused call named was never written',
      );
      assert.deepEqual(
        consulted('policy'),
        before,
        'the policy was never asked',
      );
    });

    test('below the handler, a write with its requester is refused at Clear by the read ceiling, on every realm, without the policy', async function (assert) {
      let { caller, access } = seam(APP_USER, ['boxel:read']);
      for (let kind of KINDS) {
        let before = consulted(kind);
        let written = await access.writeSource(
          {
            url: `${realmURLOf(kind)}notes.md`,
            content: '# Written',
            writeId: uuidv4(),
          },
          caller,
        );
        assert.true(isRealmRefusal(written), `${kind}: refused`);
        assert.strictEqual(
          isRealmRefusal(written) ? written.refused : undefined,
          'ceiling-exceeded',
          `${kind}: the ceiling refuses what the ACL or the policy would admit`,
        );
        assert.deepEqual(
          consulted(kind),
          before,
          `${kind}: the policy was never consulted`,
        );
      }
    });
  });

  module('reads (§8.3 test 3, read half)', function () {
    test('a boxel:read connection reads a card on a realm its user owns, one anyone may read, and one whose policy grants it, and may change none', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      for (let kind of KINDS) {
        assert.deepEqual(
          readOf(await readCard(token, kind)),
          { isError: false, firstName: 'Mango', can: [] },
          `${kind}: read, with nothing it may change`,
        );
      }
    });

    test('asking whether a read ceiling may write is told no, and no grant of the policy is evaluated', async function (assert) {
      let reader = seam(APP_USER, ['boxel:read']);
      let writer = seam(APP_USER, ['boxel:read', 'boxel:write']);
      for (let kind of KINDS) {
        let checks = [{ target: cardURLOf(kind), operation: 'update' }];
        let before = consulted(kind);
        let told = await reader.access.checkCapabilities(
          { realm: realmURLOf(kind), checks },
          reader.caller,
        );
        assert.false(isRealmRefusal(told), `${kind}: ${JSON.stringify(told)}`);
        assert.deepEqual(
          (told as Capabilities).checks.map(({ allowed }) => allowed),
          [false],
          `${kind}: a read ceiling may not update`,
        );
        let afterReader = consulted(kind);
        assert.strictEqual(
          afterReader.predicateEvaluations,
          before.predicateEvaluations,
          `${kind}: no grant was evaluated for the write the ceiling refused`,
        );

        let granted = await writer.access.checkCapabilities(
          { realm: realmURLOf(kind), checks },
          writer.caller,
        );
        assert.deepEqual(
          (granted as Capabilities).checks.map(({ allowed }) => allowed),
          [true],
          `${kind}: the same user under a write ceiling may update, so only the ceiling said no`,
        );
        if (kind === 'policy') {
          assert.true(
            consulted(kind).predicateEvaluations >
              afterReader.predicateEvaluations,
            'the write ceiling’s question did reach the policy’s grant',
          );
        }
      }
    });
  });

  module('what a connection may do (§8.3 test 4)', function () {
    test('a boxel:write connection may do no more than its user, and the policy is asked only where the ACL declines', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read boxel:write');
      let expected: Record<Kind, string[]> = {
        // The ACL lets the user write both, so they may update and delete.
        owned: ['update', 'delete'],
        open: ['update', 'delete'],
        // The policy grants an update and no delete.
        policy: ['update'],
      };
      for (let kind of KINDS) {
        assert.deepEqual(
          readOf(await readCard(token, kind)),
          { isError: false, firstName: 'Mango', can: expected[kind] },
          `${kind}: read, and may do what its user may`,
        );
      }

      // On the realm that has a policy: its owner, whom the ACL admits, is
      // answered without it, and the app's user, whom the ACL lists nowhere,
      // only through it.
      let owner = await tokenFor(OWNER, 'boxel:read boxel:write');
      let before = consulted('policy');
      assert.deepEqual(
        readOf(await readCard(owner.token, 'policy')),
        { isError: false, firstName: 'Mango', can: ['update', 'delete'] },
        'the owner may do what the ACL gives them',
      );
      assert.deepEqual(
        consulted('policy'),
        before,
        'the ACL admitted the owner, so the policy was never asked',
      );
      await readCard(token, 'policy');
      assert.true(
        consulted('policy').predicateEvaluations > before.predicateEvaluations,
        'the ACL declined the app’s user, so the policy decided',
      );
    });

    test('a boxel:write connection of a user a realm doesn’t admit reads nothing there', async function (assert) {
      let { token } = await tokenFor(STRANGER, 'boxel:read boxel:write');
      let answers: Record<string, unknown> = {};
      for (let kind of ['owned', 'policy'] as const) {
        let answer = await readCard(token, kind);
        answers[kind] = {
          isError: answer.isError,
          refused: answer.structuredContent?.refused,
        };
      }
      assert.deepEqual(answers, {
        owned: { isError: true, refused: 'forbidden' },
        policy: { isError: true, refused: 'not-found' },
      });
    });
  });

  module('taking access away (§8.3 test 5)', function () {
    test('a permission row removed applies on the next call', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      await assertReads(assert, token);
      await query(dbAdapter, [
        'DELETE FROM realm_user_permissions WHERE realm_url = ',
        param(realmURLOf('owned')),
        ' AND username = ',
        param(APP_USER),
      ]);
      let after = await readCard(token, 'owned');
      assert.true(after.isError);
      assert.strictEqual(after.structuredContent?.refused, 'forbidden');
    });

    test('revoking the OAuth grant applies on the next call', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      await assertReads(assert, token);
      let revoked = await revokeOAuthToken(
        started!.server,
        { client_id: 'boxel-cli', token },
        { host: HOST },
      );
      assert.strictEqual(revoked.status, 200, revoked.text);
      await assertInvalidToken(assert, token);
    });

    test("the operator's revoke-sessions applies on the next call", async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
      await assertReads(assert, token);
      await revokeUserSessionsAndOAuthGrants(dbAdapter, APP_USER);
      await assertInvalidToken(assert, token);
    });

    test("a password change's first revocation applies on the next call", async function (assert) {
      let { token, grantId } = await tokenFor(APP_USER, 'boxel:read');
      await assertReads(assert, token);
      // The password changed after the grant was made, and its sweep is now
      // due: the grant is dated before the change, which the sweep dates a
      // delay before itself.
      await dbAdapter.execute(
        `UPDATE oauth_provider_grants
            SET created_at = now() - ($2::integer + 60000) * interval '1 millisecond'
          WHERE id = $1`,
        { bind: [grantId, DEVICE_SWEEP_DELAY_MS] },
      );
      await dbAdapter.execute(
        `INSERT INTO password_change_device_sweeps (user_id, sweep_at)
           VALUES ($1, now())`,
        { bind: [APP_USER] },
      );
      await runDueDeviceSweeps({
        dbAdapter,
        matrixClient: { matrixURL },
      } as unknown as Parameters<typeof runDueDeviceSweeps>[0]);
      await assertInvalidToken(assert, token);
    });

    // The connection reads the owned realm's card before access is taken
    // away.
    async function assertReads(assert: Assert, token: string) {
      assert.deepEqual(
        readOf(await readCard(token, 'owned')),
        { isError: false, firstName: 'Mango', can: [] },
        'the connection reads before',
      );
    }

    async function assertInvalidToken(assert: Assert, token: string) {
      let response = await callTool(token, READ_CARD_TOOL_NAME, {
        url: cardURLOf('owned'),
      });
      assert.strictEqual(response.status, 401, response.text);
      assert.strictEqual(
        response.headers['www-authenticate'],
        INVALID_TOKEN_CHALLENGE,
      );
    }
  });
});
