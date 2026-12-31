import QUnit from 'qunit';
const { module, test } = QUnit;
import { readdirSync } from 'fs';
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
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { RealmProcedure } from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  readPermissions,
  updatePermissions,
} from '@cardstack/runtime-common/realm-procedures/procedures/realm-permissions';
import { MCP_TOOLS } from '@cardstack/mcp-server/src/tools';
import { READ_CARD_TOOL_NAME } from '@cardstack/mcp-server/src/tools/read-card';
import { CREATE_FILES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-files';
import { EDIT_FILE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/edit-file';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
import { UPDATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/update-cards';
import {
  REALM_ACCESS_CALLS,
  isRealmRefusal,
  type Capabilities,
} from '@cardstack/mcp-server/src/realm-access';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import { execute } from '../realm-procedures/server.ts';
import { clear } from '../realm-procedures/clear.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import type { ServerProcedure } from '../realm-procedures/procedure.ts';
import { deleteRealm } from '../realm-procedures/procedures/delete-realm.ts';
import {
  archiveRealm,
  unarchiveRealm,
} from '../realm-procedures/procedures/archive-realm.ts';
import {
  publishRealm,
  publishRealmOverride,
} from '../realm-procedures/procedures/publish-realm.ts';
import { unpublishRealm } from '../realm-procedures/procedures/unpublish-realm.ts';
import { readPublishProgress } from '../realm-procedures/procedures/publish-progress.ts';
import {
  checkHostURLHomePage,
  listHostURLs,
  mountHostURL,
  takeOverLegacyAddress,
  unmountHostURL,
  updateHostURL,
} from '../realm-procedures/procedures/host-urls.ts';
import {
  claimBoxelDomain,
  releaseClaimedBoxelDomain,
} from '../realm-procedures/procedures/boxel-domains.ts';
import {
  registerBot,
  unregisterBot,
} from '../realm-procedures/procedures/bot-registrations.ts';
import {
  addBotCommand,
  deleteBotCommand,
} from '../realm-procedures/procedures/bot-commands.ts';
import {
  addWebhookCommand,
  deleteWebhookCommand,
} from '../realm-procedures/procedures/webhook-commands.ts';
import {
  createIncomingWebhook,
  deleteIncomingWebhook,
  rotateIncomingWebhookSecret,
} from '../realm-procedures/procedures/incoming-webhooks.ts';
import { openEditablePublishedRealms } from '../realm-procedures/procedures/editable-published-realms.ts';
import { mintRealmSessions } from '../realm-procedures/procedures/mint-realm-sessions.ts';
import { runCommand } from '../realm-procedures/procedures/run-command.ts';
import { downloadRealm } from '../realm-procedures/procedures/download-realm.ts';
import { requestForward } from '../realm-procedures/procedures/request-forward.ts';
import {
  addSystemKey,
  deleteSystemKey,
  listSystemKeys,
  replaceSystemKey,
  setSystemKeyResponseCap,
  showSystemKey,
} from '../realm-procedures/procedures/system-keys.ts';
import {
  readDataKeyStatus,
  startReseal,
} from '../realm-procedures/procedures/data-keys.ts';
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
  boxelApiResource,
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
  waitUntil,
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
import { clearedDepsFor, inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// What a `/mcp` connection is refused, end to end: a realm server with the
// OAuth provider on, three realms, and `POST /mcp` with tokens as the provider
// stores them. Each realm admits the app's user by a different road: one they
// own, one anyone may read and write (`*`), and one whose ACL lists them
// nowhere and whose policy grants them read and update. A connection reads
// what its user may read on each, never more than its scopes or its user's
// permission allow, and loses it on the next call once either is taken away.
// A read-only connection writes nothing, and none reaches the platform's
// system keys and data keys or a realm's permissions through the procedures
// that serve them. Clear refuses a `boxel:write` connection whose user
// administers a realm every procedure that deletes, archives or publishes it,
// manages its host URLs, claims a domain, changes the user's bots, commands or
// incoming webhooks, mints realm sessions, runs a command, downloads the realm
// or forwards a request that spends credits, while it admits the same user's
// Boxel API token to each. A user's own keys, their grants and bindings, and
// sharing are kept from a connection by the connector too: it has no call for
// them, and an `/mcp` token is refused on every route outside `/mcp`. The
// policy gate's counters show when the policy was asked.
//
// The rest of `/mcp`'s refusals are proven beside the code they refuse in:
// - a token refused at `/mcp` itself is `oauth-provider-mcp-test.ts`'s, and
//   the same tokens refused on every realm and realm-server route outside
//   `/mcp` is `oauth-provider-boxel-api-test.ts`'s ("an /mcp token is refused
//   on every realm and realm-server route");
// - a `callApi` operation refused through `/mcp` is
//   `mcp-invoke-operation-test.ts`'s, and refused in a batch before anything
//   is sent `mcp-realm-access-test.ts`'s;
// - each route's answer read back through the refusal mapper's inverse,
//   against what `RealmAccess` answers for the same call, is
//   `realm-endpoints/clear-test.ts`'s ("… through /mcp" modules), and the
//   mapper and its inverse round-tripping every recorded refusal
//   `refusal-matrix/mapper-test.ts`'s;
// - a write from a version that has moved, and a retry of each write tool,
//   are in each tool's own suite (`mcp-update-cards-test.ts`,
//   `mcp-create-cards-test.ts`, `mcp-create-files-test.ts`,
//   `mcp-edit-file-test.ts`, `mcp-delete-test.ts`,
//   `mcp-create-workspace-test.ts`, `mcp-upload-file-test.ts`,
//   `mcp-invoke-operation-test.ts`).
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
      callId: 'test-call',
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

    test('is answered 403 insufficient_scope for every write tool', async function (assert) {
      let { token } = await tokenFor(APP_USER, 'boxel:read');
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
    });

    test('below the handler, a write with its requester is refused at Clear by the read ceiling, on every realm, without the policy', async function (assert) {
      let { caller, access } = seam(APP_USER, ['boxel:read']);
      for (let kind of KINDS) {
        let before = consulted(kind);
        let written = await access.writeSource(
          {
            url: `${cardURLOf(kind)}.json`,
            content: PERSON_CARD,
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

  module(
    'a boxel:read connection writes nothing (§8.3 test 3, write half)',
    function () {
      // The Person card on `kind`'s realm, as its file holds it.
      async function storedPerson(kind: Kind): Promise<string | undefined> {
        return await started!.realms[kind].operationCore.readFileAsText(
          'person-1.json',
        );
      }

      test('below the handler, a card write and a batch holding one write are refused on every realm: at Clear by the read ceiling without the policy, or, sent as a read, before a grant is evaluated for the write', async function (assert) {
        let { caller, access } = seam(APP_USER, ['boxel:read']);
        for (let kind of KINDS) {
          let card = cardURLOf(kind);
          let read = { op: 'invoke', 'boxel:name': 'read', href: card };
          let update = {
            op: 'invoke',
            'boxel:name': 'update',
            href: card,
            data: { attributes: { firstName: 'Written' } },
          };
          let stored = await storedPerson(kind);
          let send = (mode: 'read' | 'write', operations: unknown[]) =>
            access.runOperations(
              {
                realm: realmURLOf(kind),
                mode,
                body: { 'boxel:operations': operations },
                writeId: uuidv4(),
              },
              caller,
            );
          let before = consulted(kind);
          for (let [label, operations] of [
            ['a card write', [update]],
            ['a batch of a read and a write', [read, update]],
          ] as const) {
            let written = await send('write', [...operations]);
            assert.strictEqual(
              isRealmRefusal(written) ? written.refused : 'saved',
              'ceiling-exceeded',
              `${kind}, ${label}: the ceiling refuses what the ACL or the policy would admit`,
            );
          }
          assert.deepEqual(
            consulted(kind),
            before,
            `${kind}: the policy was never consulted for a batch sent as a write`,
          );

          // Sent as a read, the batch is cleared at read, and the entry that
          // writes is refused before any grant is evaluated for it, so the
          // batch costs what its read costs. A realm whose ACL admits the
          // caller says the batch should travel as a write. The policy
          // realm's ACL declines them, so it says only that the write is not
          // permitted, whether or not its policy grants it: the granted
          // `update` and the ungranted `delete` get the same answer.
          let remove = { op: 'invoke', 'boxel:name': 'delete', href: card };
          let beforeRead = consulted(kind);
          let readAlone = await send('read', [read]);
          assert.false(
            isRealmRefusal(readAlone),
            `${kind}: the read alone is answered: ${JSON.stringify(readAlone)}`,
          );
          let readCost =
            consulted(kind).predicateEvaluations -
            beforeRead.predicateEvaluations;
          let beforeBoth = consulted(kind);
          let asRead = await send('read', [read, update]);
          assert.strictEqual(
            isRealmRefusal(asRead) ? asRead.refused : 'saved',
            kind === 'policy' ? 'not-found' : 'invalid-input',
            `${kind}: a batch sent as a read refuses its write`,
          );
          assert.strictEqual(
            consulted(kind).predicateEvaluations -
              beforeBoth.predicateEvaluations,
            readCost,
            `${kind}: no grant is evaluated for the write the batch refuses`,
          );
          let removing = await send('read', [read, remove]);
          let answer = (result: unknown) =>
            isRealmRefusal(result)
              ? { refused: result.refused, reason: result.reason }
              : 'saved';
          assert.deepEqual(
            answer(removing),
            answer(asRead),
            `${kind}: a delete the batch refuses gets the update's answer`,
          );
          assert.strictEqual(
            await storedPerson(kind),
            stored,
            `${kind}: the card is unchanged`,
          );
        }
      });

      test('below the handler, a new workspace is refused at Clear by the read ceiling', async function (assert) {
        let { caller, access } = seam(APP_USER, ['boxel:read']);
        let endpoint = `mcp-read-new-${uuidv4().slice(0, 8)}`;
        let created = await access.createWorkspace(
          { endpoint, name: 'New' },
          caller,
        );
        assert.strictEqual(
          isRealmRefusal(created) ? created.refused : 'created',
          'ceiling-exceeded',
        );
        let rows = await query(dbAdapter, [
          'SELECT realm_url FROM realm_user_permissions WHERE realm_url LIKE ',
          param(`%/${endpoint}/`),
        ]);
        assert.deepEqual(rows, [], 'no workspace was made');
      });
    },
  );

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

  module('changing a realm’s policy (B4)', function () {
    test("a boxel:write connection of the realm's owner may change its policy, as the owner may (ADR 021 §1.6)", async function (assert) {
      let { token } = await tokenFor(OWNER, 'boxel:read boxel:write');
      let workspace = realmURLOf('policy');
      let realm = started!.realms.policy;
      let policyBefore = await realm.operationCore.readFileAsText(
        'policies/realm.json',
      );
      let configBefore = await realm.operationCore.readFileAsText('realm.json');
      try {
        // The versions a write sends back, as the owner reads them.
        let read = await callTool(token, READ_CARD_TOOL_NAME, {
          url: `${workspace}policies/realm`,
        });
        let { contentVersion } = read.body.result.structuredContent;
        let fetched = await callTool(token, FETCH_TOOL_NAME, {
          id: `${workspace}realm.json`,
        });
        let configEtag = fetched.body.result.structuredContent.metadata.etag;

        let writes: [string, string, Record<string, unknown>][] = [
          [
            'an update of the policy card',
            UPDATE_CARDS_TOOL_NAME,
            {
              workspace,
              updates: [
                {
                  path: 'policies/realm',
                  attributes: { rules: [] },
                  contentVersion,
                },
              ],
            },
          ],
          [
            "an edit of realm.json's policy",
            EDIT_FILE_TOOL_NAME,
            {
              workspace,
              path: 'realm.json',
              etag: configEtag,
              edits: [{ oldText: '"policy"', newText: '"formerPolicy"' }],
            },
          ],
        ];
        for (let [label, name, args] of writes) {
          let response = await callTool(token, name, args);
          assert.strictEqual(
            response.status,
            200,
            `${label}: ${response.text}`,
          );
          let answer = response.body.result as ToolAnswer;
          assert.notOk(
            answer.isError,
            `${label}: ${JSON.stringify(answer.structuredContent)}`,
          );
        }
        assert.notStrictEqual(
          await realm.operationCore.readFileAsText('policies/realm.json'),
          policyBefore,
          'the policy card holds the update',
        );
        assert.true(
          (await realm.operationCore.readFileAsText('realm.json'))?.includes(
            '"formerPolicy"',
          ),
          'realm.json holds the edit',
        );
      } finally {
        if (policyBefore !== undefined) {
          await realm.write('policies/realm.json', policyBefore);
        }
        if (configBefore !== undefined) {
          await realm.write('realm.json', configBefore);
        }
      }
    });

    test("a grant the realm's owner adds through a boxel:write connection admits its user on the next call", async function (assert) {
      let owner = await tokenFor(OWNER, 'boxel:read boxel:write');
      let stranger = await tokenFor(STRANGER, 'boxel:read');
      let workspace = realmURLOf('policy');
      let realm = started!.realms.policy;
      let policyBefore = await realm.operationCore.readFileAsText(
        'policies/realm.json',
      );
      try {
        let before = await readCard(stranger.token, 'policy');
        assert.true(before.isError, 'the policy grants the stranger nothing');

        let read = await callTool(owner.token, READ_CARD_TOOL_NAME, {
          url: `${workspace}policies/realm`,
        });
        let { contentVersion, attributes } = read.body.result.structuredContent;
        let [rule] = attributes.rules;
        let response = await callTool(owner.token, UPDATE_CARDS_TOOL_NAME, {
          workspace,
          updates: [
            {
              path: 'policies/realm',
              attributes: {
                rules: [
                  {
                    targetType: rule.targetType,
                    grants: [
                      ...rule.grants,
                      {
                        operation: 'read',
                        where: `actor() == "${STRANGER}"`,
                      },
                    ],
                  },
                ],
              },
              contentVersion,
            },
          ],
        });
        assert.notOk(
          (response.body.result as ToolAnswer).isError,
          JSON.stringify(response.body.result?.structuredContent),
        );

        // The compiled policy follows the policy card's index, which the
        // update moves.
        let after = await waitUntil(
          async () => {
            let answer = await readCard(stranger.token, 'policy');
            return answer.isError ? undefined : answer;
          },
          {
            timeout: 30000,
            timeoutMessage: 'the stranger is never admitted',
          },
        );
        assert.strictEqual(
          after?.structuredContent?.attributes?.firstName,
          'Mango',
          'the stranger reads the card the new grant opens',
        );
      } finally {
        if (policyBefore !== undefined) {
          await realm.write('policies/realm.json', policyBefore);
        }
      }
    });

    test('a boxel:write connection of a user whom only the policy lets write changes neither the policy card nor realm.json (ADR 024 §1.3)', async function (assert) {
      let owner = await tokenFor(OWNER, 'boxel:read boxel:write');
      let { token } = await tokenFor(APP_USER, 'boxel:read boxel:write');
      let workspace = realmURLOf('policy');
      let realm = started!.realms.policy;
      let policyBefore = await realm.operationCore.readFileAsText(
        'policies/realm.json',
      );
      let configBefore = await realm.operationCore.readFileAsText('realm.json');

      // The versions a write sends back, as the owner reads them, since the
      // app's user may read neither file.
      let read = await callTool(owner.token, READ_CARD_TOOL_NAME, {
        url: `${workspace}policies/realm`,
      });
      let { contentVersion } = read.body.result.structuredContent;
      let fetched = await callTool(owner.token, FETCH_TOOL_NAME, {
        id: `${workspace}realm.json`,
      });
      let configEtag = fetched.body.result.structuredContent.metadata.etag;

      let writes: [string, string, Record<string, unknown>][] = [
        [
          'an update of the policy card',
          UPDATE_CARDS_TOOL_NAME,
          {
            workspace,
            updates: [
              {
                path: 'policies/realm',
                attributes: { rules: [] },
                contentVersion,
              },
            ],
          },
        ],
        [
          "an edit of realm.json's policy",
          EDIT_FILE_TOOL_NAME,
          {
            workspace,
            path: 'realm.json',
            etag: configEtag,
            edits: [{ oldText: '"policy"', newText: '"formerPolicy"' }],
          },
        ],
      ];
      for (let [label, name, args] of writes) {
        let response = await callTool(token, name, args);
        let answer = response.body.result as ToolAnswer;
        assert.true(
          answer.isError,
          `${label} is refused: ${JSON.stringify(answer.structuredContent)}`,
        );
      }
      assert.strictEqual(
        await realm.operationCore.readFileAsText('policies/realm.json'),
        policyBefore,
        'the policy card is unchanged',
      );
      assert.strictEqual(
        await realm.operationCore.readFileAsText('realm.json'),
        configBefore,
        'realm.json is unchanged',
      );
    });
  });

  module('what no connection reaches (§8.3 test 6)', function () {
    test("no procedure for key management or a realm's permissions admits a boxel:write connection, though its user owns the realm", async function (assert) {
      let { caller } = seam(APP_USER, ['boxel:read', 'boxel:write']);
      let refusedAs = (executed: unknown) =>
        isRefusal(executed)
          ? `${executed.kind} ${executed.reason.code}`
          : 'admitted';
      let noInput = (name: string) => async () => {
        throw new Error(`${name} read its input for a call it refused`);
      };

      for (let procedure of [
        listSystemKeys,
        showSystemKey,
        addSystemKey,
        replaceSystemKey,
        deleteSystemKey,
        setSystemKeyResponseCap,
        readDataKeyStatus,
        startReseal,
      ] as ServerProcedure<any, any, any, any>[]) {
        let { name } = procedure.descriptor;
        let executed = await execute(
          clearedDepsFor(dbAdapter, `${ORIGIN}/`) as any,
          procedure,
          {
            requester: caller.requester,
            target: { kind: 'server' },
            input: noInput(name),
            transport: 'mcp',
          },
          noLimits,
        );
        assert.strictEqual(
          refusedAs(executed),
          'unauthenticated authentication-required',
          `${name}: only the operator's service calls it`,
        );
      }

      for (let kind of KINDS) {
        for (let procedure of [readPermissions, updatePermissions]) {
          let { name } = procedure.descriptor;
          let executed = await started!.realms[kind].execute(
            procedure as RealmProcedure<any, any>,
            {
              requester: caller.requester,
              target: { url: realmURLOf(kind) },
              input: noInput(name),
              transport: 'mcp',
            },
            noLimits,
          );
          assert.strictEqual(
            refusedAs(executed),
            'final ceiling-exceeded',
            `${kind}, ${name}: no ceiling reaches administer`,
          );
        }
      }
    });

    // Asked of Clear alone, so the Boxel API token's admission runs no work:
    // its clearance is what shows the refusal is the connector's.
    test('a boxel:write connection is refused what administers a realm or its user’s account, though its user administers the realm, while their Boxel API token is admitted', async function (assert) {
      let { caller } = seam(APP_USER, ['boxel:read', 'boxel:write']);
      let boxelApi = requesterFromOAuthCaller(
        caller.oauthCaller,
        boxelApiResource(buildRegistry(ORIGIN), ORIGIN),
      );
      let host = clearedDepsFor(dbAdapter, `${ORIGIN}/`);
      let owned: Target = {
        kind: 'realm',
        realm: realmURLOf('owned'),
        registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
      };
      let clearedAs = (outcome: unknown) =>
        isRefusal(outcome)
          ? `${outcome.kind} ${outcome.reason.code}: ${outcome.message}`
          : 'admitted';

      for (let procedure of [
        deleteRealm,
        archiveRealm,
        unarchiveRealm,
        publishRealm,
        unpublishRealm,
        publishRealmOverride,
        readPublishProgress,
        listHostURLs,
        checkHostURLHomePage,
        mountHostURL,
        updateHostURL,
        unmountHostURL,
        takeOverLegacyAddress,
        claimBoxelDomain,
        releaseClaimedBoxelDomain,
        registerBot,
        unregisterBot,
        addBotCommand,
        deleteBotCommand,
        addWebhookCommand,
        deleteWebhookCommand,
        createIncomingWebhook,
        deleteIncomingWebhook,
        rotateIncomingWebhookSecret,
        mintRealmSessions,
        openEditablePublishedRealms,
        runCommand,
        downloadRealm,
        requestForward,
      ] as ServerProcedure<any, any, any, any>[]) {
        let { descriptor } = procedure;
        let target: Target =
          descriptor.target === 'realm' ? owned : { kind: 'caller' };
        assert.strictEqual(
          clearedAs(
            await clear(caller.requester, descriptor, target, 'mcp', host),
          ),
          'final forbidden: this can’t be done through /mcp',
          `${descriptor.name}: refused to the connector`,
        );
        assert.strictEqual(
          clearedAs(await clear(boxelApi, descriptor, target, 'http', host)),
          'admitted',
          `${descriptor.name}: admitted to a Boxel API token`,
        );
      }
    });

    // Every realm-server procedure, cleared for a `boxel:write` connection
    // whose user administers the realm. A procedure added later that Clear
    // admits it to fails here until it is weighed against ADR 056 §1.5: it
    // joins this list, or sets `refusesConnector`.
    test('Clear admits a boxel:write connection to no realm-server procedure but those listed', async function (assert) {
      let { caller } = seam(APP_USER, ['boxel:read', 'boxel:write']);
      let host = clearedDepsFor(dbAdapter, `${ORIGIN}/`);
      let targets: Record<string, Target> = {
        caller: { kind: 'caller' },
        realm: {
          kind: 'realm',
          realm: realmURLOf('owned'),
          registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
        },
        realms: { kind: 'realms', realms: [realmURLOf('owned')] } as Target,
        server: { kind: 'server' },
      };
      let dir = join(import.meta.dirname, '../realm-procedures/procedures');
      let admitted: string[] = [];
      for (let file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        for (let value of Object.values(await import(join(dir, file)))) {
          let descriptor = (value as ServerProcedure<any, any, any, any>)
            ?.descriptor;
          if (!descriptor?.posture) {
            continue;
          }
          let outcome = await clear(
            caller.requester,
            descriptor,
            targets[descriptor.target],
            'mcp',
            host,
          );
          if (!isRefusal(outcome)) {
            admitted.push(descriptor.name);
          }
        }
      }
      assert.deepEqual(admitted.sort(), [
        'capture',
        'checkBoxelDomainAvailability',
        'connectStatus',
        'createServerSession',
        'createStripeSession',
        'createUser',
        'createWorkspace',
        'editWorkspaces',
        'fetchUser',
        'findRealmEventRooms',
        'listArchivedRealms',
        'listBotCommands',
        'listBotRegistrations',
        'listCatalogRealms',
        'listCodemodNotices',
        'listIncomingWebhooks',
        'listPublicRealms',
        'listWebhookCommands',
        'listWorkspaces',
        'prerenderModule',
        'readCardTypeSummaries',
        'readClaimedBoxelDomain',
        'readHostAppShell',
        'readRealmIndexCounts',
        'readRealmInfo',
        'readSecureOriginInfo',
        'readUserDisplayName',
        'recordClientTelemetry',
        'searchCards',
        'searchEntries',
        'waitingAutomationApprovals',
      ]);
    });

    // `RealmAccess` is the only way a tool reaches a realm or the realm
    // server, so a call it lacks is one no connection can make. A call added
    // to it fails here until it is weighed against what a connection must
    // never reach.
    test('the connector offers no call that manages keys or sharing, changes permissions, publishes, archives or deletes a realm, or runs a command', function (assert) {
      assert.deepEqual([...REALM_ACCESS_CALLS].sort(), [
        'atomicWrite',
        'capture',
        'checkCapabilities',
        'createWorkspace',
        'deleteCard',
        'deleteFile',
        'indexingErrors',
        'lint',
        'listDirectory',
        'listWorkspaces',
        'prerenderModule',
        'readCard',
        'readDefinition',
        'readFile',
        'runOperations',
        'searchCards',
        'searchEntries',
        'writeBinary',
        'writeSource',
      ]);
    });
  });
});
