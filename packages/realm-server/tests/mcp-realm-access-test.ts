import QUnit from 'qunit';
import { randomUUID } from 'crypto';
const { module, test } = QUnit;
import { basename, join } from 'path';
import type { Dirent } from 'fs';
import fsExtra from 'fs-extra';
const { existsSync, readdirSync, readFileSync, removeSync, writeFileSync } =
  fsExtra;
import { v4 as uuidv4 } from 'uuid';
import {
  DBRateLimitStore,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  getOrCreateUser,
  param,
  query,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  VirtualNetwork,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import { createAutomationRun } from '@cardstack/runtime-common/automation-runs';
import { ri, rri } from '@cardstack/runtime-common/realm-identifiers';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { OperationsFailure } from '@cardstack/runtime-common/realm-procedures/procedures/run-operations';
import {
  requestDefinitionLookup,
  WRITE_LOCK_RETRY_AFTER_SECONDS,
  WriteLockTimeoutError,
} from '@cardstack/runtime-common/card-operations';
import { FilterRefersToNonexistentTypeError } from '@cardstack/runtime-common/definition-lookup';
import {
  REFUSAL_REASON_CODES,
  isRefusal,
  type Refusal,
  type RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { disclose } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import type { Realm } from '@cardstack/runtime-common';
import type {
  OperationError,
  OperationErrorCode,
} from '@cardstack/runtime-common/card-operations';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import {
  isRealmRefusal,
  type CardDocument,
  type CardError,
  type RealmRefusal,
  type RealmRefusalCode,
} from '@cardstack/mcp-server/src/realm-access';
import {
  READ_WORKSPACE,
  realmAccessContract,
  type RealmAccessHarness,
  type WorkspaceSeed,
} from '@cardstack/mcp-server/src/realm-access-contract';
import { listWorkspacesTool } from '@cardstack/mcp-server/src/tools/list-workspaces';
import { readCardTool } from '@cardstack/mcp-server/src/tools/read-card';
import { fetchTool } from '@cardstack/mcp-server/src/tools/fetch';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import type { McpTool } from '@cardstack/mcp-server/src/types';
import {
  CONTENT_HASH_WHOLE_LIMIT_BYTES,
  computeContentHash,
} from '@cardstack/runtime-common/content-hash';
import {
  connectorRefusal,
  inProcessRealmAccess,
  mcpCallTaker,
  type InProcessRealmAccessHost,
} from '../lib/mcp-realm-access.ts';
import {
  mcpCallLimits,
  takeMcpBucket,
  type McpLimits,
} from '../lib/mcp-limits.ts';
import { uploadStaging } from '../lib/upload-staging.ts';
import { readDefinition } from '@cardstack/runtime-common/realm-procedures/procedures/read-definition';
import {
  DEFAULT_LIMITS,
  readBytesWithin,
} from '@cardstack/mcp-server/src/limits';
import {
  mint,
  type BaseClearance,
} from '@cardstack/runtime-common/realm-procedures/contract';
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
import { verifyOAuthTabToken } from '../lib/oauth-tab-token.ts';
import { renderSessionOf } from '../prerender/affinity.ts';
import { sessionsGoInMemory } from '../prerender/render-runner.ts';
import {
  admitSearch,
  getSearchInFlight,
  getSearchRequestsInFlight,
  resetSearchAdmissionForTests,
  setSearchAdmissionForTests,
} from '../search-inflight.ts';
import {
  createJWT,
  ensureMatrixAdminUser,
  realmConfigCardJSON,
  realmSecretSeed,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import type { SuperTest, Test } from 'supertest';
import {
  inProcessHostFor,
  realmsOf,
  registerListUser,
  setWorkspaceListOf,
} from './helpers/workspace-list.ts';
import { registerServedRealm } from './helpers/capture-route.ts';
import { warmLintThread } from './helpers/lint-thread.ts';

// =====================================================================// The realm server's in-process `RealmAccess` (`lib/mcp-realm-access.ts`),
// held to the contract every implementation keeps
// (`@cardstack/mcp-server/src/realm-access-contract`), with one realm
// mounted, the contract's read workspace: the access is called as the
// connector's tools call it, with the requester the `/mcp` controller would
// build. Then what the contract can't reach: the procedure's refusals, which
// no token that reaches the tool can cause.
// =====================================================================
const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

// The contract's read workspace, the one realm mounted here, and the users
// who may and may not read it.
const READ_REALM = `${SERVER}read/`;
const READ_REALM_READER = '@mcp-read-reader:localhost';
const READ_REALM_STRANGER = '@mcp-read-stranger:localhost';
const READ_REALM_WRITER = '@mcp-read-writer:localhost';

const READ_REALM_FILES = {
  [`${READ_WORKSPACE.typeModule}.gts`]: `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import { bxl, jq } from "@cardstack/bxl";
    export class Person extends CardDef {
      @field firstName = contains(StringField);
      @field greeting = contains(StringField, {
        computeVia: bxl(jq\`js_add("Hello, "; .firstName)\`),
      });
    }
  `,
  [`${READ_WORKSPACE.card}.json`]: JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName: READ_WORKSPACE.firstName },
      meta: {
        adoptsFrom: {
          module: `./${READ_WORKSPACE.typeModule}`,
          name: READ_WORKSPACE.typeName,
        },
      },
    },
  }),
  [`${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`]:
    READ_WORKSPACE.fileContent,
  // A card whose type sends a request outside the realm, which no batch
  // through `/mcp` may run.
  'calls/status.gts': `
    import { CardDef } from "@cardstack/base/card-api";
    import { operation } from "@cardstack/base/operations";
    export class Status extends CardDef {
      @operation static status = {
        base: 'callApi',
        label: 'Read the service status',
        url: 'https://vendor.example/graphql',
        graphql: { document: 'query { status }' },
      };
    }
  `,
  'calls/today.json': JSON.stringify({
    data: {
      type: 'card',
      meta: { adoptsFrom: { module: './status', name: 'Status' } },
    },
  }),
  // A type whose `read` reshapes its cards, leaving out the `id` and the
  // fields a reader isn't shown.
  'projected.gts': `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import { operation, bxl } from "@cardstack/base/operations";
    export class Report extends CardDef {
      @field headline = contains(StringField);
      @field salary = contains(StringField);
      @operation static read = {
        base: 'read',
        output: bxl\`{data: {type: "card", attributes: {headline: .data.attributes.headline}}}\`,
      };
    }
  `,
  'report.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: { headline: 'Quarterly Review', salary: '120000' },
      meta: { adoptsFrom: { module: './projected', name: 'Report' } },
    },
  }),
};

// A type written to the read workspace after it was indexed, so the
// definition cache holds no entry for it until a read renders it: it inherits
// `firstName`, computes one field, holds a list, links to one card and to
// many, and declares an operation.
const PET_MODULE = `
  import {
    contains,
    containsMany,
    field,
    linksTo,
    linksToMany,
  } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";
  import { ${READ_WORKSPACE.typeName} } from "./${READ_WORKSPACE.typeModule}";
  import { bxl, jq } from "@cardstack/bxl";

  export class Pet extends ${READ_WORKSPACE.typeName} {
    @field nickname = contains(StringField, {
      computeVia: bxl(jq\`.firstName\`),
    });
    @field owner = linksTo(${READ_WORKSPACE.typeName});
    @field tags = containsMany(StringField);
    @field vets = linksToMany(${READ_WORKSPACE.typeName});

    @operation static named = {
      base: 'query',
      query: { filter: { on: () => Pet, eq: { firstName: 'Mango' } } },
    };
  }
`;

// A module that fails as it loads.
const BROKEN_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  export class Broken extends CardDef {
    @field title = contains(NoSuchField);
  }
`;

// Every file under `dir`, by its path there, sorted.
function filesIn(dir: string): string[] {
  return (
    readdirSync(dir, { recursive: true, withFileTypes: true }) as Dirent[]
  )
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

// The test server mounts the read workspace without the `realm_registry` row
// a deployment gives it; a realm-server procedure that names it as its target
// finds it there.
async function registerReadRealm(db: PgAdapter): Promise<void> {
  await query(db, [
    `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
    param(READ_REALM),
    `, 'source', 'test/read', 'test-owner') ON CONFLICT (url) DO NOTHING`,
  ]);
}

// The read workspace is the only realm a URL names here: a call that names
// any other is not found.
function mcpHost(
  db: PgAdapter,
  realm: Realm,
  mcpLimits?: McpLimits,
): InProcessRealmAccessHost {
  return inProcessHostFor(
    db,
    SERVER,
    async (url) => (String(url).startsWith(realm.url) ? realm : undefined),
    undefined,
    mcpLimits,
  );
}

function oauthCaller(user: string, scopes: readonly string[]): OAuthCaller {
  return {
    user,
    userId: uuidv4(),
    // A grant of its own, so no two callers share a rate bucket.
    grantId: uuidv4(),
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
    callId: 'test-call',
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
  // The contract's lint cases run a real lint.
  warmLintThread(hooks);
  let db: PgAdapter;
  let readRealm: Realm;
  let readRealmPath: string;
  let readRealmRequest: SuperTest<Test>;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(READ_REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [READ_REALM_READER]: ['read'],
      [READ_REALM_WRITER]: ['read', 'write'],
    },
    fileSystem: READ_REALM_FILES,
    onRealmSetup: ({ dbAdapter, testRealm, testRealmPath, request }) => {
      db = dbAdapter;
      readRealm = testRealm;
      readRealmPath = testRealmPath;
      readRealmRequest = request;
    },
  });

  hooks.beforeEach(async function () {
    await registerServedRealm(db, READ_REALM);
  });

  let harness: RealmAccessHarness<RealmServerMcpCaller> = {
    access: () => inProcessRealmAccess(mcpHost(db, readRealm)),
    served: [
      'listDirectory',
      'searchCards',
      'searchEntries',
      'readCard',
      'indexingErrors',
      'readFile',
      'checkCapabilities',
      'lint',
      'prerenderModule',
      'capture',
      'readDefinition',
      'createWorkspace',
      'writeSource',
      'writeBinary',
      'runOperations',
      'atomicWrite',
      'deleteCard',
      'deleteFile',
    ],
    async writeWorkspace() {
      await registerReadRealm(db);
      return {
        url: READ_REALM,
        writer: callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']),
        reader: callerOf(READ_REALM_READER, ['boxel:read', 'boxel:write']),
        readOnlyWriter: callerOf(READ_REALM_WRITER, ['boxel:read']),
      };
    },
    async readWorkspace() {
      await registerReadRealm(db);
      return {
        url: READ_REALM,
        reader: callerOf(READ_REALM_READER, ['boxel:read', 'boxel:write']),
        stranger: callerOf(READ_REALM_STRANGER, ['boxel:read', 'boxel:write']),
        readOnlyWriter: callerOf(READ_REALM_WRITER, ['boxel:read']),
        writer: callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']),
      };
    },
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

  test("an OAuth caller's write that would change the realm's policy is refused, and nothing is written", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let url = `${READ_REALM}realm.json`;
    let policy = JSON.stringify({
      data: {
        type: 'card',
        attributes: { policy: './realm-policy' },
        meta: {
          adoptsFrom: {
            module: '@cardstack/base/realm-config',
            name: 'RealmConfig',
          },
        },
      },
    });
    for (let write of [
      () =>
        access.writeSource(
          { url, content: policy, writeId: 'w-policy' },
          writer,
        ),
      () =>
        access.writeBinary(
          {
            url,
            contentType: 'application/octet-stream',
            bytes: new TextEncoder().encode(policy),
            writeId: 'w-policy-binary',
          },
          writer,
        ),
    ]) {
      let refused = refusalIn(await write());
      assert.strictEqual(refused.refused, 'forbidden');
      assert.ok(
        refused.message.includes('connected with OAuth'),
        refused.message,
      );
    }
    let read = await access.readFile({ url }, writer);
    let holdsWrite =
      !isRealmRefusal(read) && read.content.includes('./realm-policy');
    assert.false(holdsWrite, 'realm.json does not hold the write');
  });

  test("an OAuth caller's batch that would change the realm's policy card is refused, and nothing is written", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let original = await readRealm.operationCore.readFileAsText('realm.json');
    let policyCard = JSON.stringify({
      data: {
        type: 'card',
        attributes: { cardInfo: { name: 'Policy' } },
        meta: {
          adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
        },
      },
    });
    await readRealm.write(
      'realm.json',
      realmConfigCardJSON({ policy: `${READ_REALM}policy` }),
    );
    await readRealm.write('policy.json', policyCard);
    try {
      let changed = JSON.parse(policyCard);
      changed.data.attributes.cardInfo.name = 'Taken';
      for (let entry of [
        {
          op: 'invoke',
          'boxel:name': 'update',
          href: `${READ_REALM}policy`,
          data: changed.data,
        },
        { op: 'invoke', 'boxel:name': 'delete', href: `${READ_REALM}policy` },
      ]) {
        let refused = refusalIn(
          await access.runOperations(
            {
              realm: READ_REALM,
              mode: 'write',
              writeId: randomUUID(),
              body: { 'boxel:operations': [entry] },
            },
            writer,
          ),
        );
        assert.strictEqual(
          refused.refused,
          'forbidden',
          `${entry['boxel:name']}: ${refused.message}`,
        );
        assert.strictEqual(
          await readRealm.operationCore.readFileAsText('policy.json'),
          policyCard,
          `${entry['boxel:name']}: the policy card is untouched`,
        );
      }
    } finally {
      if (original !== undefined) {
        await readRealm.write('realm.json', original);
      }
      await readRealm.delete('policy.json');
    }
  });

  test("an OAuth caller's removal of the realm's policy card or config is refused, and nothing is removed", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let original = await readRealm.operationCore.readFileAsText('realm.json');
    let policyCard = JSON.stringify({
      data: {
        type: 'card',
        attributes: { cardInfo: { name: 'Policy' } },
        meta: {
          adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
        },
      },
    });
    let config = realmConfigCardJSON({ policy: `${READ_REALM}policy` });
    await readRealm.write('realm.json', config);
    await readRealm.write('policy.json', policyCard);
    try {
      for (let [label, remove] of [
        [
          'deleteCard of the policy card',
          () =>
            access.deleteCard(
              { url: `${READ_REALM}policy`, writeId: randomUUID() },
              writer,
            ),
        ],
        [
          'deleteFile of the policy card',
          () =>
            access.deleteFile(
              { url: `${READ_REALM}policy.json`, writeId: randomUUID() },
              writer,
            ),
        ],
        [
          'deleteFile of realm.json',
          () =>
            access.deleteFile(
              { url: `${READ_REALM}realm.json`, writeId: randomUUID() },
              writer,
            ),
        ],
      ] as const) {
        let refused = refusalIn(await remove());
        assert.strictEqual(
          refused.refused,
          'forbidden',
          `${label}: ${refused.message}`,
        );
        assert.strictEqual(
          await readRealm.operationCore.readFileAsText('policy.json'),
          policyCard,
          `${label}: the policy card is untouched`,
        );
        assert.strictEqual(
          await readRealm.operationCore.readFileAsText('realm.json'),
          config,
          `${label}: realm.json is untouched`,
        );
      }
    } finally {
      if (original !== undefined) {
        await readRealm.write('realm.json', original);
      }
      await readRealm.delete('policy.json');
    }
  });

  test('a batch that sends a request outside the realm is refused, before anything is sent', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let refused = refusalIn(
      await access.runOperations(
        {
          realm: READ_REALM,
          mode: 'write',
          writeId: randomUUID(),
          body: {
            'boxel:operations': [
              {
                op: 'invoke',
                'boxel:name': 'status',
                href: `${READ_REALM}calls/today`,
              },
            ],
          },
        },
        writer,
      ),
    );
    assert.strictEqual(refused.refused, 'forbidden', refused.message);
    assert.ok(refused.message.includes('through /mcp'), refused.message);
  });

  // A batch turned away before it wrote, at a 5xx, is unavailable, says
  // nothing was written, and says when to call again.
  test('a batch that could not take its write locks is unavailable, and says when to call again', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    readRealm.__testOnlySetBeforeBatchLock(async () => {
      throw new WriteLockTimeoutError(readRealm.url, 100);
    });
    let outcome;
    try {
      outcome = await access.runOperations(
        {
          realm: READ_REALM,
          mode: 'write',
          writeId: randomUUID(),
          body: {
            'boxel:operations': [
              {
                op: 'invoke',
                'boxel:name': 'create',
                'boxel:creationPath': 'lock-timeout/person',
                data: {
                  type: 'card',
                  attributes: { firstName: 'Van' },
                  meta: {
                    adoptsFrom: {
                      module: `${READ_REALM}${READ_WORKSPACE.typeModule}`,
                      name: READ_WORKSPACE.typeName,
                    },
                  },
                },
              },
            ],
          },
        },
        writer,
      );
    } finally {
      readRealm.__testOnlySetBeforeBatchLock(undefined);
    }
    let refused = refusalIn(outcome);
    assert.strictEqual(refused.refused, 'unavailable', refused.message);
    assert.true(
      refused.message.startsWith(
        'The batch was not run, and nothing was written:',
      ),
      refused.message,
    );
    assert.false(
      refused.message.includes('may have landed'),
      'a batch turned away before it wrote does not say it may have written',
    );
    assert.strictEqual(
      refused.next,
      `Wait ${WRITE_LOCK_RETRY_AFTER_SECONDS} seconds, then call this tool again.`,
    );
  });

  // Any other 5xx may have come after a write committed, so it says the
  // writes may have landed, and names where in the batch it failed.
  test('a batch that failed for another reason says its writes may have landed', function (assert) {
    for (let code of ['internal-error', 'upstream-timeout'] as const) {
      let { message } = new OperationsFailure({
        ...operationError(code === 'internal-error' ? 500 : 504, code),
        meta: { entry: 1 },
      });
      assert.true(
        message.includes('its writes may have landed'),
        `${code}: ${message}`,
      );
      assert.true(
        message.includes('(entry 1 of the batch, counting from 0)'),
        `${code}: ${message}`,
      );
    }
  });

  test("a batch's id reaches the realm as its client request id, so its indexing can be asked after", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let written = await access.runOperations(
      {
        realm: READ_REALM,
        mode: 'write',
        writeId: randomUUID(),
        body: {
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'create',
              'boxel:creationPath': 'batch-id/person',
              data: {
                type: 'card',
                attributes: { firstName: 'Van' },
                meta: {
                  adoptsFrom: {
                    module: `${READ_REALM}${READ_WORKSPACE.typeModule}`,
                    name: READ_WORKSPACE.typeName,
                  },
                },
              },
            },
          ],
        },
      },
      writer,
    );
    if (isRealmRefusal(written)) {
      throw new Error(`the batch was refused: ${written.message}`);
    }
    let report = await access.indexingErrors(
      { realm: READ_REALM, touchedBy: written.writeId, waitMs: 20000 },
      writer,
    );
    if (isRealmRefusal(report)) {
      throw new Error(`the report was refused: ${report.message}`);
    }
    let write = (
      report.meta as { write?: { touchedBy?: string; outcome?: string } }
    ).write;
    assert.strictEqual(write?.touchedBy, written.writeId);
    assert.strictEqual(
      write?.outcome,
      'clean',
      "the batch's indexing is found",
    );
  });

  test("a write over the realm's size limit for the file is refused as invalid input", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let tooLarge = new Uint8Array(DEFAULT_FILE_SIZE_LIMIT_BYTES + 1).fill(0x61);
    let source = refusalIn(
      await access.writeSource(
        {
          url: `${READ_REALM}too-large/source.txt`,
          content: new TextDecoder().decode(tooLarge),
          writeId: 'w-too-large-source',
        },
        writer,
      ),
    );
    assert.strictEqual(source.refused, 'invalid-input', source.message);
    let binary = refusalIn(
      await access.writeBinary(
        {
          url: `${READ_REALM}too-large/binary.bin`,
          contentType: 'application/octet-stream',
          bytes: tooLarge,
          writeId: 'w-too-large-binary',
        },
        writer,
      ),
    );
    assert.strictEqual(binary.refused, 'invalid-input', binary.message);
    assert.ok(
      binary.message.includes('exceeds maximum allowed size'),
      binary.message,
    );
  });

  test('a write naming the version its caller read is refused once the file has moved past it', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let url = `${READ_REALM}if-match/note.md`;
    let created = await access.writeSource(
      { url, content: 'read\n', writeId: 'w-if-match-0' },
      writer,
    );
    if (isRealmRefusal(created)) {
      throw new Error(`the write was refused: ${created.message}`);
    }
    let read = await access.readFile({ url }, writer);
    if (isRealmRefusal(read) || !read.version) {
      throw new Error('the read reported no version');
    }

    let first = await access.writeSource(
      {
        url,
        content: 'first\n',
        ifMatch: read.version,
        writeId: 'w-if-match-1',
      },
      writer,
    );
    assert.false(isRealmRefusal(first), 'a write at the version read lands');
    let second = refusalIn(
      await access.writeSource(
        {
          url,
          content: 'second\n',
          ifMatch: read.version,
          writeId: 'w-if-match-2',
        },
        writer,
      ),
    );
    assert.strictEqual(second.refused, 'version-conflict', second.message);
    let after = await access.readFile({ url }, writer);
    assert.strictEqual(
      isRealmRefusal(after) ? undefined : after.content,
      'first\n',
      'the file holds the write that landed',
    );
  });

  test('a binary write naming a version the file has moved past is refused', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let versionOf = (
      outcome: Awaited<ReturnType<typeof access.writeSource>>,
    ) => {
      if (isRealmRefusal(outcome) || !outcome.version) {
        throw new Error('the write reported no version');
      }
      return outcome.version;
    };

    let binaryUrl = `${READ_REALM}if-match/data.bin`;
    let writeBytes = (bytes: number[], ifMatch?: string) =>
      access.writeBinary(
        {
          url: binaryUrl,
          contentType: 'application/octet-stream',
          bytes: new Uint8Array(bytes),
          ...(ifMatch ? { ifMatch } : {}),
          writeId: `w-if-match-bin-${bytes.join('')}`,
        },
        writer,
      );
    let staleBinary = versionOf(await writeBytes([1, 2, 3]));
    let currentBinary = versionOf(await writeBytes([4, 5, 6]));
    let binary = refusalIn(await writeBytes([7, 8, 9], staleBinary));
    assert.strictEqual(binary.refused, 'version-conflict', binary.message);
    assert.false(
      isRealmRefusal(await writeBytes([7, 8, 9], currentBinary)),
      'a binary write at the current version lands',
    );
  });

  test("a file write's id reaches the realm as its client request id, so its indexing can be asked after", async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let writeId = `w-${Date.now()}`;
    let written = await access.writeSource(
      {
        url: `${READ_REALM}write-id/note.md`,
        content: '# Written\n',
        writeId,
      },
      writer,
    );
    if (isRealmRefusal(written)) {
      throw new Error(`the write was refused: ${written.message}`);
    }
    let report = await access.indexingErrors(
      { realm: READ_REALM, touchedBy: writeId, waitMs: 20000 },
      writer,
    );
    if (isRealmRefusal(report)) {
      throw new Error(`the report was refused: ${report.message}`);
    }
    let write = (
      report.meta as { write?: { touchedBy?: string; outcome?: string } }
    ).write;
    assert.strictEqual(write?.touchedBy, writeId);
    assert.notStrictEqual(
      write?.outcome,
      'no-index-pass',
      "an indexing carries the write's id",
    );
  });

  test('the writeId an atomic batch is sent reaches the realm as its client request id, so its indexing can be asked after', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let writeId = `w-atomic-${Date.now()}`;
    let written = await access.atomicWrite(
      {
        realm: READ_REALM,
        writeId,
        operations: [
          {
            op: 'add',
            href: 'write-id/batch-note.md',
            data: { type: 'source', attributes: { content: '# Batch\n' } },
          },
        ],
      },
      writer,
    );
    if (isRealmRefusal(written)) {
      throw new Error(`the batch was refused: ${written.message}`);
    }
    let report = await access.indexingErrors(
      { realm: READ_REALM, touchedBy: writeId, waitMs: 20000 },
      writer,
    );
    if (isRealmRefusal(report)) {
      throw new Error(`the report was refused: ${report.message}`);
    }
    let write = (
      report.meta as { write?: { touchedBy?: string; outcome?: string } }
    ).write;
    assert.strictEqual(write?.touchedBy, writeId);
    assert.notStrictEqual(
      write?.outcome,
      'no-index-pass',
      "an indexing carries the batch's write id",
    );
  });

  test('a binary write the staging area has no room for is unavailable, and says when to call again', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let staging = uploadStaging as unknown as { limit: number };
    let limit = staging.limit;
    staging.limit = 1;
    let outcome;
    try {
      outcome = await access.writeBinary(
        {
          url: `${READ_REALM}no-room/blob.bin`,
          contentType: 'application/octet-stream',
          bytes: new Uint8Array([1, 2, 3, 4]),
          writeId: 'w-no-room',
        },
        writer,
      );
    } finally {
      staging.limit = limit;
    }
    let refused = refusalIn(outcome);
    assert.strictEqual(refused.refused, 'unavailable');
    assert.strictEqual(refused.message, 'Upload staging capacity exhausted');
    assert.strictEqual(
      refused.next,
      'Wait 1 second, then call this tool again.',
    );
  });

  // The read tools over this access, on a card the realm indexed: the
  // `/mcp` end-to-end module (`mcp-read-card-test.ts`) serves its realm at
  // port 0, where the stack's renderer can't index a card.
  async function callTool(
    tool: McpTool<RealmServerMcpCaller>,
    args: Record<string, unknown>,
    caller: RealmServerMcpCaller,
  ) {
    let result = await tool.call(
      args,
      caller,
      {},
      {
        realmAccess: inProcessRealmAccess(mcpHost(db, readRealm)),
        docs: NO_DOCS,
        deadline: Infinity,
        limits: DEFAULT_LIMITS,
      },
    );
    return result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
  }

  test('boxel_read_card answers a card its workspace reshapes as the workspace gave it, though it has no id', async function (assert) {
    let card = `${READ_REALM}report`;
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let read = await callTool(readCardTool, { url: card }, reader);
    assert.notOk(read.isError, JSON.stringify(read.structuredContent));
    let value = read.structuredContent;
    assert.strictEqual(value.id, card);
    assert.true(value.projected, 'the read says it was reshaped');
    assert.deepEqual(value.card, {
      type: 'card',
      attributes: { headline: 'Quarterly Review' },
    });
    assert.strictEqual(
      typeof value.etag,
      'string',
      'the card still has its validator',
    );
    assert.deepEqual(
      value.can,
      [],
      'asked in the realm that answered, though the reshaped card has no meta',
    );
  });

  test("boxel_read_card answers a card with its computed fields, the route's validator, its stored file's version, and what the token may do", async function (assert) {
    let card = `${READ_REALM}${READ_WORKSPACE.card}`;
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let read = await callTool(readCardTool, { url: card }, reader);
    assert.notOk(read.isError, JSON.stringify(read.structuredContent));
    let value = read.structuredContent;
    assert.strictEqual(value.id, card);
    assert.strictEqual(value.path, READ_WORKSPACE.card);
    assert.deepEqual(value.type, {
      module: `${READ_REALM}person`,
      name: 'Person',
    });
    let attributes = value.attributes as Record<string, unknown>;
    assert.strictEqual(attributes.firstName, READ_WORKSPACE.firstName);
    assert.strictEqual(
      attributes.greeting,
      `Hello, ${READ_WORKSPACE.firstName}`,
      'a computed field',
    );
    assert.strictEqual(
      value.contentVersion,
      computeContentHash(READ_REALM_FILES[`${READ_WORKSPACE.card}.json`]),
      'the version of the stored bytes',
    );
    let route = await readRealmRequest
      .get(`/read/${READ_WORKSPACE.card}`)
      .set('Accept', 'application/vnd.card+json')
      .set(
        'Authorization',
        `Bearer ${createJWT(readRealm, READ_REALM_READER, ['read'])}`,
      );
    assert.strictEqual(route.status, 200, route.text);
    // The route folds its reader into the validator, which a conditional
    // write takes off again: the card's validator is the rest.
    assert.strictEqual(
      value.etag,
      route.headers['etag'].replace(/~r[0-9a-f]{16}"$/, '"'),
      "the validator is the route's ETag, without the reader's part",
    );
    assert.deepEqual(value.can, [], 'a reader may not update or delete it');

    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let asWriter = await callTool(readCardTool, { url: card }, writer);
    assert.deepEqual(
      asWriter.structuredContent.can,
      ['update', 'delete'],
      'a writer with a write token may do both',
    );
    let readOnlyWriter = callerOf(READ_REALM_WRITER, ['boxel:read']);
    let asReadOnlyWriter = await callTool(
      readCardTool,
      { url: card },
      readOnlyWriter,
    );
    assert.deepEqual(
      asReadOnlyWriter.structuredContent.can,
      [],
      'and neither over a read token',
    );
  });

  test('boxel_read_card after a write waits for that write to index, then answers the card as written with a clean check', async function (assert) {
    let card = `${READ_REALM}${READ_WORKSPACE.card}`;
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);
    let writeId = 'mcp-read-after-write';
    let write = await readRealmRequest
      .patch(`/read/${READ_WORKSPACE.card}`)
      .set('Accept', SupportedMimeType.CardJson)
      .set(
        'Authorization',
        `Bearer ${createJWT(readRealm, READ_REALM_WRITER, ['read', 'write'])}`,
      )
      // The write answers before its indexing finishes, so the read is what
      // waits for it.
      .set(SKIP_INDEX_WAIT_HEADER, 'true')
      .set('X-Boxel-Client-Request-Id', writeId)
      .send({
        data: {
          type: 'card',
          attributes: { firstName: 'Paper' },
          meta: { adoptsFrom: { module: './person', name: 'Person' } },
        },
      });
    assert.strictEqual(write.status, 200, write.text);

    let read = await callTool(
      readCardTool,
      { url: card, afterWrite: writeId },
      writer,
    );
    assert.notOk(read.isError, JSON.stringify(read.structuredContent));
    let value = read.structuredContent;
    let check = value.check as Record<string, unknown>;
    assert.strictEqual(check.checks, 'ok', JSON.stringify(check));
    assert.true(check.indexed);
    let attributes = value.attributes as Record<string, unknown>;
    assert.strictEqual(attributes.firstName, 'Paper', 'the card as written');
    assert.strictEqual(
      attributes.greeting,
      'Hello, Paper',
      'its computed fields recomputed',
    );
  });

  test("fetch answers a card's URL as its .json file as saved, and a file as its text, each with its version", async function (assert) {
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let card = `${READ_REALM}${READ_WORKSPACE.card}`;
    let fetched = await callTool(fetchTool, { id: card }, reader);
    assert.notOk(fetched.isError, JSON.stringify(fetched.structuredContent));
    let { id, url, text, metadata } = fetched.structuredContent as {
      id: string;
      url: string;
      text: string;
      metadata: Record<string, unknown>;
    };
    let stored = READ_REALM_FILES[`${READ_WORKSPACE.card}.json`];
    assert.strictEqual(id, `${card}.json`);
    assert.strictEqual(url, `${card}.json`);
    assert.strictEqual(text, stored, 'the file as saved');
    assert.false(text.includes('greeting'), 'with no computed field');
    assert.strictEqual(metadata.etag, computeContentHash(stored));

    let file = `${READ_REALM}${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`;
    let markdown = await callTool(fetchTool, { id: file }, reader);
    assert.notOk(markdown.isError, JSON.stringify(markdown.structuredContent));
    assert.strictEqual(
      markdown.structuredContent.text,
      READ_WORKSPACE.fileContent,
    );
    assert.strictEqual(
      (markdown.structuredContent.metadata as { etag?: string }).etag,
      computeContentHash(READ_WORKSPACE.fileContent),
    );
  });

  // An OAuth caller's batch is held to the policy-change guard (ADR 021
  // §1.6): one that would change what the realm's policy admits is refused
  // whole, as a forbidden write, and leaves the realm as it was.
  test("a batch that would change the realm's policy is refused forbidden, and nothing is written", async function (assert) {
    await registerReadRealm(db);
    let configPath = join(readRealmPath, 'realm.json');
    let before = existsSync(configPath)
      ? readFileSync(configPath, 'utf8')
      : undefined;
    let outcome = await inProcessRealmAccess(
      mcpHost(db, readRealm),
    ).atomicWrite(
      {
        realm: READ_REALM,
        writeId: 'w-atomic-1',
        operations: [
          {
            op: 'add',
            href: 'notes/beside-the-policy.md',
            data: { type: 'source', attributes: { content: '# Beside\n' } },
          },
          {
            op: before === undefined ? 'add' : 'update',
            href: 'realm.json',
            data: JSON.parse(
              realmConfigCardJSON({
                name: 'Renamed',
                policy: `${READ_REALM}policy`,
              }),
            ).data,
          },
        ],
      },
      callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']),
    );
    let refused = refusalIn(outcome);
    assert.strictEqual(refused.refused, 'forbidden', refused.message);
    assert.ok(
      refused.message.includes('may not change'),
      `the guard's words: ${refused.message}`,
    );
    assert.false(
      existsSync(join(readRealmPath, 'notes/beside-the-policy.md')),
      'the rest of the batch was not written',
    );
    assert.strictEqual(
      existsSync(configPath) ? readFileSync(configPath, 'utf8') : undefined,
      before,
      'the realm config is as it was',
    );
  });

  // A card over the realm's size limit refuses the batch as input the realm
  // won't take, saying so, and nothing in it is written.
  test('a batch with a card over the size limit is refused invalid-input, and nothing is written', async function (assert) {
    await registerReadRealm(db);
    let outcome = await inProcessRealmAccess(
      mcpHost(db, readRealm),
    ).atomicWrite(
      {
        realm: READ_REALM,
        writeId: 'w-atomic-2',
        operations: [
          {
            op: 'add',
            href: 'sizes/small.md',
            data: { type: 'source', attributes: { content: '# Small\n' } },
          },
          {
            op: 'add',
            href: 'sizes/large.json',
            data: {
              type: 'card',
              attributes: {
                firstName: 'a'.repeat(DEFAULT_CARD_SIZE_LIMIT_BYTES + 1),
              },
              meta: { adoptsFrom: { module: './person', name: 'Person' } },
            },
          },
        ],
      },
      callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']),
    );
    let refused = refusalIn(outcome);
    assert.strictEqual(refused.refused, 'invalid-input', refused.message);
    assert.ok(
      /too large|size|exceed/i.test(refused.message),
      `says why: ${refused.message}`,
    );
    for (let path of ['sizes/small.md', 'sizes/large.json']) {
      assert.false(
        existsSync(join(readRealmPath, path)),
        `${path}: not written`,
      );
    }
  });

  // A card whose type declares its own `create` is written through that
  // declaration, on a path of its own: the guard holds there too.
  test('a batch that creates a card its type declares a create for, beside a policy change, is refused forbidden, and nothing is written', async function (assert) {
    await registerReadRealm(db);
    writeFileSync(
      join(readRealmPath, 'memo.gts'),
      `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { operation } from "@cardstack/base/operations";
        export class Memo extends CardDef {
          @field body = contains(StringField);
          @field stamp = contains(StringField);
          @operation static create = {
            base: 'create',
            of: () => Memo,
            fill: { stamp: 'created' },
          };
        }
      `,
    );
    let memo = (body: string) => ({
      type: 'card',
      attributes: { body },
      meta: { adoptsFrom: { module: `${READ_REALM}memo`, name: 'Memo' } },
    });
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let writer = callerOf(READ_REALM_WRITER, ['boxel:read', 'boxel:write']);

    // The type's create carries the memo out: it stamps what it mints.
    let alone = await access.atomicWrite(
      {
        realm: READ_REALM,
        writeId: 'w-atomic-alone',
        operations: [
          { op: 'add', href: 'memos/alone.json', data: memo('Alone') },
        ],
      },
      writer,
    );
    assert.false(isRealmRefusal(alone), JSON.stringify(alone));
    // The create mints the memo where it chooses; the batch answers where.
    let [{ data: minted }] = (
      alone as { 'atomic:results': { data: { id: string } }[] }
    )['atomic:results'];
    let mintedPath = minted.id.slice(READ_REALM.length);
    let stamped = JSON.parse(
      readFileSync(
        join(
          readRealmPath,
          mintedPath.endsWith('.json') ? mintedPath : `${mintedPath}.json`,
        ),
        'utf8',
      ),
    ) as { data: { attributes: { stamp?: string } } };
    assert.strictEqual(
      stamped.data.attributes.stamp,
      'created',
      "the memo was written through its type's create",
    );

    let configPath = join(readRealmPath, 'realm.json');
    let before = existsSync(configPath)
      ? readFileSync(configPath, 'utf8')
      : undefined;
    let filesBefore = filesIn(readRealmPath);
    let outcome = await access.atomicWrite(
      {
        realm: READ_REALM,
        writeId: 'w-atomic-beside',
        operations: [
          { op: 'add', href: 'memos/beside.json', data: memo('Beside') },
          {
            op: before === undefined ? 'add' : 'update',
            href: 'realm.json',
            data: JSON.parse(
              realmConfigCardJSON({
                name: 'Renamed',
                policy: `${READ_REALM}policy`,
              }),
            ).data,
          },
        ],
      },
      writer,
    );
    let refused = refusalIn(outcome);
    assert.strictEqual(refused.refused, 'forbidden', refused.message);
    assert.ok(
      refused.message.includes('may not change'),
      `the guard's words: ${refused.message}`,
    );
    assert.deepEqual(
      filesIn(readRealmPath),
      filesBefore,
      'no memo was written, wherever its create would have put it',
    );
    assert.strictEqual(
      existsSync(configPath) ? readFileSync(configPath, 'utf8') : undefined,
      before,
      'the realm config is as it was',
    );
  });

  // A binary file too large to read whole carries, from its read or from its
  // indexed metadata, the hash of all its bytes as its `etag`, as a whole
  // read's version is.
  test('fetch gives a binary file too large to read whole the hash of its bytes as its etag', async function (assert) {
    let bytes = new Uint8Array(readBytesWithin(DEFAULT_LIMITS.resultBytes) * 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i * 7919) % 256;
    }
    await readRealm.write('large.bin', bytes);
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let fetched = await callTool(
      fetchTool,
      { id: `${READ_REALM}large.bin` },
      reader,
    );
    assert.notOk(fetched.isError, JSON.stringify(fetched.structuredContent));
    let metadata = fetched.structuredContent.metadata as {
      etag?: string;
      binary?: boolean;
    };
    assert.true(metadata.binary, 'answered as a binary file');
    assert.strictEqual(
      metadata.etag,
      computeContentHash(bytes),
      'the hash of the whole file, though only part of it was read',
    );
  });

  // A read that names no `maxBytes` takes what a result can hold
  // (`readBytesWithin`); one that names it takes up to the largest text file
  // a write holds, as an edit reads its file, and no more. Each carries the
  // whole file's version.
  test('a read takes what a result holds by default, and up to the write limit when it asks', async function (assert) {
    let resultBytes = 2048;
    let ceiling = readBytesWithin(resultBytes);
    let content = 'a'.repeat(ceiling * 4);
    writeFileSync(join(readRealmPath, 'long.txt'), content);
    let access = inProcessRealmAccess(
      mcpHost(db, readRealm, {
        rate: DEFAULT_LIMITS.rate,
        resultBytes,
        store: new DBRateLimitStore(db),
      }),
    );
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let url = `${READ_REALM}long.txt`;
    let cut = await access.readFile({ url }, reader);
    let whole = await access.readFile({ url, maxBytes: ceiling * 5 }, reader);
    if (isRealmRefusal(cut) || isRealmRefusal(whole)) {
      throw new Error(`refused: ${JSON.stringify([cut, whole])}`);
    }
    assert.strictEqual(
      cut.content.length,
      ceiling,
      'cut at what a result holds',
    );
    assert.true(cut.truncated, 'says it was cut');
    assert.strictEqual(whole.content, content, 'read whole when it asks');
    assert.strictEqual(whole.truncated, undefined);
    assert.strictEqual(whole.version, computeContentHash(content));
    if (cut.version !== undefined) {
      assert.strictEqual(
        cut.version,
        whole.version,
        "a cut read's version, where given, is the whole file's",
      );
    }

    // Pages past the start, which the realm reads without holding the bytes
    // before them, carry the file's length and no version but the whole
    // file's.
    let middle = await access.readFile({ url, offset: ceiling }, reader);
    let half = Math.floor(ceiling / 2);
    let last = await access.readFile(
      { url, offset: ceiling * 3 + half },
      reader,
    );
    if (isRealmRefusal(middle) || isRealmRefusal(last)) {
      throw new Error(`refused: ${JSON.stringify([middle, last])}`);
    }
    assert.strictEqual(middle.content.length, ceiling);
    assert.true(middle.truncated);
    assert.strictEqual(middle.size, content.length);
    assert.strictEqual(last.content.length, ceiling - half, 'the rest of it');
    assert.strictEqual(last.truncated, undefined);
    assert.strictEqual(last.size, content.length);
    for (let page of [middle, last]) {
      if (page.version !== undefined) {
        assert.strictEqual(page.version, whole.version);
      }
    }
  });

  // A workspace that holds files past what a content hash covers whole still
  // has its reads held to the hash's limit, so an edit's version check covers
  // all of the file it edits.
  test('a read that asks for more is held to what a content hash covers, under a larger file limit', async function (assert) {
    let before = process.env.FILE_SIZE_LIMIT_BYTES;
    process.env.FILE_SIZE_LIMIT_BYTES = String(
      CONTENT_HASH_WHOLE_LIMIT_BYTES * 2,
    );
    try {
      let access = inProcessRealmAccess(mcpHost(db, readRealm));
      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      writeFileSync(
        join(readRealmPath, 'huge.txt'),
        'b'.repeat(CONTENT_HASH_WHOLE_LIMIT_BYTES + 10),
      );
      let huge = await access.readFile(
        {
          url: `${READ_REALM}huge.txt`,
          maxBytes: CONTENT_HASH_WHOLE_LIMIT_BYTES * 2,
        },
        reader,
      );
      if (isRealmRefusal(huge)) {
        throw new Error(`refused: ${huge.message}`);
      }
      assert.strictEqual(
        huge.content.length,
        CONTENT_HASH_WHOLE_LIMIT_BYTES,
        "cut at the hash's limit, not the file limit",
      );
      assert.true(huge.truncated);

      // Its end, read past every chunk the file streams before it.
      let end = await access.readFile(
        {
          url: `${READ_REALM}huge.txt`,
          offset: CONTENT_HASH_WHOLE_LIMIT_BYTES,
        },
        reader,
      );
      if (isRealmRefusal(end)) {
        throw new Error(`refused: ${end.message}`);
      }
      assert.strictEqual(end.content, 'b'.repeat(10));
      assert.strictEqual(end.truncated, undefined);
      assert.strictEqual(end.size, CONTENT_HASH_WHOLE_LIMIT_BYTES + 10);
    } finally {
      removeSync(join(readRealmPath, 'huge.txt'));
      if (before === undefined) {
        delete process.env.FILE_SIZE_LIMIT_BYTES;
      } else {
        process.env.FILE_SIZE_LIMIT_BYTES = before;
      }
    }
  });

  test('a read from inside a character of a text file is refused, and from its start is read', async function (assert) {
    // "é" is two bytes: 0xC3 0xA9.
    writeFileSync(join(readRealmPath, 'accents.txt'), 'aé€b');
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    let url = `${READ_REALM}accents.txt`;
    let inside = await access.readFile({ url, offset: 2 }, reader);
    assert.true(isRealmRefusal(inside), JSON.stringify(inside));
    assert.strictEqual(
      isRealmRefusal(inside) ? inside.refused : undefined,
      'invalid-input',
    );
    let page = await access.readFile({ url, offset: 1, maxBytes: 4 }, reader);
    if (isRealmRefusal(page)) {
      throw new Error(`refused: ${page.message}`);
    }
    // "€" is three bytes, so four bytes from "é" end inside it, which is
    // left out.
    assert.strictEqual(page.content, 'é');
    assert.true(page.truncated);
  });

  // What an `/mcp` card read is told when the card's assembly ends short of
  // a document (`cardDocumentOf`): a card whose source the index hasn't
  // caught up with, and one whose index row records an error. A card whose
  // type definition can't be read just now is
  // `card-read-definition-not-ready-test.ts`'s.
  test('a card the index has not caught up with is not found, and says so', async function (assert) {
    // Written straight to disk, so the realm has no index row for it.
    writeFileSync(
      join(readRealmPath, 'unindexed.json'),
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { firstName: 'Pending' },
          meta: { adoptsFrom: { module: './person', name: 'Person' } },
        },
      }),
    );
    let url = `${READ_REALM}unindexed`;
    assert.deepEqual(
      refusalIn(
        await inProcessRealmAccess(mcpHost(db, readRealm)).readCard(
          { url },
          callerOf(READ_REALM_READER, ['boxel:read']),
        ),
      ),
      { refused: 'not-found', message: `${url} has not finished indexing` },
    );
  });

  test('a card whose index row records an error is answered with the error, whatever its status, and a healthy card with its validator', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let caller = callerOf(READ_REALM_READER, ['boxel:read']);
    let url = `${READ_REALM}${READ_WORKSPACE.card}`;
    let healthy = await access.readCard({ url }, caller);
    assert.false(isRealmRefusal(healthy), JSON.stringify(healthy));
    assert.strictEqual(
      typeof (healthy as CardDocument).etag,
      'string',
      `a validator: ${JSON.stringify(healthy)}`,
    );
    // Each a status the route would mirror, one it keeps for a card that
    // isn't there, and ones no HTTP error has: the error is the card's,
    // whatever status it was recorded with.
    for (let status of [400, 403, 404, 422, 500, 520, 0]) {
      // The instance row is keyed by its `.json` URL, with the card's URL as
      // its alias.
      await db.execute(
        `UPDATE boxel_index
         SET has_error = TRUE, error_doc = $1::jsonb
         WHERE (url = $2 OR file_alias = $2) AND type = 'instance'`,
        {
          bind: [
            JSON.stringify({
              message: 'boom',
              status,
              title: 'Some Error',
              additionalErrors: null,
            }),
            url,
          ],
        },
      );
      let outcome = await access.readCard({ url }, caller);
      assert.false(isRealmRefusal(outcome), `status ${status}: not refused`);
      let { cardError } = outcome as CardError;
      assert.strictEqual(cardError?.title, 'Some Error', `status ${status}`);
      assert.true(
        cardError.message.includes('boom'),
        `status ${status}: the message is the error's: ${cardError.message}`,
      );
      assert.strictEqual(typeof cardError.status, 'number');
    }
  });

  // A workspace's indexing errors name its URL, looked up the same way; the
  // answers a realm gives are `clear-test.ts`'s ('reading indexing errors
  // through /mcp'), and a report on one write is the route's
  // (`indexing-errors-test.ts`). A filter to one write reaches no realm this
  // server doesn't hold either.
  test('indexing errors of a workspace no realm on this server holds are not found, filtered or not, and a URL that is none is invalid', async function (assert) {
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
    let caller = callerOf('@mcp-indexing-errors:localhost', ['boxel:read']);
    let realm = 'http://127.0.0.1:4444/no-such-realm/';
    for (let filter of [
      {},
      { touchedBy: 'client-request-1' },
      { touchedBy: 'client-request-1', waitMs: 1000 },
    ]) {
      let outcome = refusalIn(
        await access.indexingErrors({ realm, ...filter }, caller),
      );
      assert.strictEqual(
        outcome.refused,
        'not-found',
        `${JSON.stringify(filter)} is not found`,
      );
    }
    let notAURL = refusalIn(
      await access.indexingErrors({ realm: 'not a url' }, caller),
    );
    assert.strictEqual(notAURL.refused, 'invalid-input');
  });

  // A module check runs code the caller chose, so an `/mcp` caller's render
  // holds only tab tokens its grant bounds (ADR 021 §1.5): read-only
  // `module-check` tokens naming `/mcp`, whatever the connection's scopes,
  // handed to the tab in memory and keyed to an affinity of their own.
  test('renders a module check for a read or a write connection under read-only tab tokens its grant bounds', async function (assert) {
    await registerReadRealm(db);
    let rendered: { url: string; auth: string }[] = [];
    let access = inProcessRealmAccess({
      ...mcpHost(db, readRealm),
      prerenderer: {
        async prerenderModule(args) {
          rendered.push({ url: args.url, auth: args.auth });
          return {
            id: args.url,
            status: 'ready',
            nonce: '1',
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: [],
            definitions: {},
          };
        },
        async prerenderVisit() {
          throw new Error('not used by a module check');
        },
        async runCommand() {
          throw new Error('not used by a module check');
        },
      },
    });
    let url = `${READ_REALM}person.gts`;
    for (let scopes of [['boxel:read'], ['boxel:read', 'boxel:write']]) {
      rendered = [];
      let caller = callerOf(READ_REALM_WRITER, scopes);
      let answer = await access.prerenderModule({ url }, caller);
      assert.false(isRealmRefusal(answer), JSON.stringify(answer));
      assert.strictEqual(
        (answer as { data: { id: string } }).data.id,
        url,
        'answers the module check',
      );
      assert.strictEqual(rendered.length, 1, 'renders once');
      let [{ auth }] = rendered;
      assert.deepEqual(renderSessionOf(auth), {
        kind: 'oauth-tab',
        user: READ_REALM_WRITER,
        grant: caller.oauthCaller.grantId,
      });
      assert.true(sessionsGoInMemory(auth), 'the tab holds them in memory');
      let sessions = JSON.parse(auth) as Record<string, string>;
      assert.true(READ_REALM in sessions, 'a token for the module’s realm');
      for (let [realm, token] of Object.entries(sessions)) {
        let verified = verifyOAuthTabToken(token, realmSecretSeed, 'unused');
        if (!verified.ok) {
          throw new Error(`${realm}'s tab token didn't verify`);
        }
        assert.strictEqual(verified.context.purpose, 'module-check', realm);
        assert.strictEqual(verified.context.resource, MCP.id, realm);
        assert.strictEqual(
          verified.context.grantId,
          caller.oauthCaller.grantId,
          realm,
        );
        let claimed = (
          JSON.parse(
            Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
          ) as { permissions: string[] }
        ).permissions;
        assert.false(
          claimed.includes('write'),
          `${scopes.join(' ')}: ${realm}'s token claims no write: ${claimed}`,
        );
      }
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
      await inProcessRealmAccess(mcpHost(db, readRealm)).listWorkspaces(
        {},
        caller,
      ),
    );
    assert.strictEqual(outcome.refused, 'ceiling-exceeded');
    assert.strictEqual(
      outcome.message,
      'requires read, scopes allow nothing',
      "the procedure's wording",
    );
  });

  test("an automation run's card is read by its URL in either scheme, as the realm lookup matches a realm whatever the scheme", async function (assert) {
    await getOrCreateUser(db, READ_REALM_WRITER);
    let run = await createAutomationRun(db, {
      automationId: rri(`${READ_REALM}automations/nightly`),
      realm: ri(READ_REALM),
      trigger: 'nightly',
      slot: '2030-01-01T08:30:00.000Z',
      actsAs: READ_REALM_WRITER,
    });
    let access = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) => {
        let named = new URL(String(url));
        named.protocol = new URL(readRealm.url).protocol;
        return named.href.startsWith(readRealm.url) ? readRealm : undefined;
      }),
    );
    let caller = callerOf(READ_REALM_WRITER, ['boxel:read']);
    let cardURL = `${READ_REALM}_automation-runs/${run.id}`;
    let ids = [];
    for (let url of [cardURL, cardURL.replace(/^http:/, 'https:')]) {
      let outcome = (await access.readCard({ url }, caller)) as {
        document?: { data?: { id?: string } };
      };
      ids.push(outcome.document?.data?.id);
    }
    assert.deepEqual(
      ids,
      [cardURL, cardURL],
      'both spellings read the run as its card, named as the realm names it',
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
      await inProcessRealmAccess(mcpHost(db, readRealm)).listWorkspaces(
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
      await inProcessRealmAccess(mcpHost(db, readRealm)).listWorkspaces(
        {},
        caller,
      ),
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
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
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
      ...mcpHost(db, readRealm),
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
      'run-write-not-staged': 'forbidden',
      'route-not-mapped': 'forbidden',
      'insufficient-scope': 'forbidden',
      'assume-user': 'forbidden',
      archived: 'archived',
      'ceiling-exceeded': 'ceiling-exceeded',
      'invalid-input': 'invalid-input',
      'not-found': 'not-found',
      conflict: 'version-conflict',
      'already-exists': 'already-exists',
      unprocessable: 'invalid-input',
      'too-early': 'unavailable',
      'card-write-refused': 'version-conflict',
      'atomic-write-refused': 'already-exists',
      'file-write-refused': 'forbidden',
      'run-staged': 'invalid-input',
      'index-unavailable': 'unavailable',
      'rate-limited': 'rate-limited',
      'count-unavailable': 'rate-limit-unavailable',
      overloaded: 'unavailable',
      'operation-refused': 'not-found',
      'operations-refused': 'not-found',
      'invalid-query': 'invalid-input',
      'invalid-capability-check': 'invalid-input',
      'empty-lint-source': 'invalid-input',
      'connect-session-dead': 'authentication-required',
      'render-credential-unavailable': 'render-credential-unavailable',
      'not-a-run': 'forbidden',
      'invalid-automation-query': 'invalid-input',
      'run-refused': 'not-found',
    };
    for (let code of REFUSAL_REASON_CODES) {
      let reason = (
        code === 'insufficient-scope' || code === 'ceiling-exceeded'
          ? { code, scope: ['boxel:write'] }
          : code === 'rate-limited' || code === 'overloaded'
            ? { code, retryAfterSeconds: 5 }
            : code === 'operation-refused' ||
                code === 'operations-refused' ||
                code === 'invalid-capability-check' ||
                code === 'run-refused'
              ? { code, error: operationError(404, 'unknown-operation') }
              : code === 'card-write-refused'
                ? {
                    code,
                    error: {
                      status: 412,
                      title: 'Precondition Failed',
                      detail: 'the card moved',
                    },
                  }
                : code === 'file-write-refused'
                  ? {
                      code,
                      error: {
                        as: 'error',
                        status: 403,
                        title: 'Forbidden',
                        detail:
                          'An app connected with OAuth may not change the policy',
                      },
                    }
                  : code === 'run-staged'
                    ? {
                        code,
                        id: 'http://127.0.0.1:4444/realm/_indexing-errors',
                      }
                    : code === 'already-exists'
                      ? { code, id: 'http://127.0.0.1:4444/mango/notes/' }
                      : code === 'atomic-write-refused'
                        ? {
                            code,
                            refused: {
                              as: 'errors',
                              status: 409,
                              errors: [
                                {
                                  title: 'Resource already exists',
                                  detail: 'Resource a.md already exists',
                                  status: 409,
                                },
                              ],
                              alreadyExists: ['a.md'],
                            },
                          }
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
    // A batch's own refusal too, naming the entry it refused and its card,
    // and one turned away for a limit says when to send it again.
    for (let [status, code, refused] of [
      [400, 'wrong-entry-point', 'invalid-input'],
      [401, 'actor-required', 'authentication-required'],
      [409, 'version-conflict', 'version-conflict'],
    ] as const) {
      assert.strictEqual(
        connectorRefusal(
          refusalWith({
            code: 'operations-refused',
            error: operationError(status, code),
          }),
        ).refused,
        refused,
        `operations-refused at ${status}`,
      );
    }
    let limited = connectorRefusal(
      refusalWith({
        code: 'operations-refused',
        error: {
          ...operationError(429, 'rate-limited'),
          id: 'http://realm.test/pets/mango',
          meta: { retryAfterSeconds: 3, entry: 2 },
        },
      }),
    );
    assert.deepEqual(
      [limited.refused, limited.next],
      ['rate-limited', 'Wait 3 seconds, then call this tool again.'],
    );
    assert.true(
      limited.message.endsWith(
        '(entry 2 of the batch, counting from 0; card http://realm.test/pets/mango)',
      ),
      `the refused entry and its card are named: ${limited.message}`,
    );
    // An unknown name's refusal carries the names the realm listed.
    let unknown = connectorRefusal(
      refusalWith({
        code: 'operations-refused',
        error: {
          ...operationError(404, 'unknown-operation'),
          meta: { entry: 0, available: ['rename', 'read'] },
        },
      }),
    );
    assert.deepEqual(
      [unknown.reason, unknown.available],
      ['unknown-operation', ['rename', 'read']],
    );
    // A create through `/_operations`, or a card or file write, at a path
    // that holds a file is `already-exists`, as a retry whose first attempt
    // landed is refused; any other 409 stays a version conflict.
    let alreadyThere = {
      status: 409,
      title: 'Resource already exists',
      detail: 'a card is already stored at Person/ada.json',
    };
    for (let [reason, refused] of [
      [
        {
          code: 'operation-refused',
          error: { ...alreadyThere, code: 'invalid-params' },
        },
        'already-exists',
      ],
      [{ code: 'card-write-refused', error: alreadyThere }, 'already-exists'],
      [
        { code: 'file-write-refused', error: { as: 'error', ...alreadyThere } },
        'already-exists',
      ],
      [
        {
          code: 'operation-refused',
          error: operationError(409, 'invalid-params'),
        },
        'version-conflict',
      ],
      [
        {
          code: 'card-write-refused',
          error: { status: 409, title: 'Conflict', detail: 'the card moved' },
        },
        'version-conflict',
      ],
    ] as const) {
      assert.strictEqual(
        connectorRefusal(refusalWith(reason as RefusalReason)).refused,
        refused,
        `${reason.code} titled ${reason.error.title}`,
      );
    }
    // An atomic batch's other refusals are named by the status the batch
    // answered with: an `update` of a missing path, a malformed batch, a card
    // error the write raised (an OAuth caller's policy change, say).
    for (let [refused, code] of [
      [
        {
          as: 'errors',
          status: 404,
          errors: [{ title: 'Resource does not exist', status: 404 }],
        },
        'not-found',
      ],
      // A path that holds a file and one that holds none: named for the
      // lowest status, which the route answers with.
      [
        {
          as: 'errors',
          status: 404,
          errors: [
            { title: 'Resource already exists', status: 409 },
            { title: 'Resource does not exist', status: 404 },
          ],
          alreadyExists: ['a.md'],
        },
        'not-found',
      ],
      [
        { as: 'errors', status: 400, errors: [{ title: 'Invalid' }] },
        'invalid-input',
      ],
      [
        { as: 'card-error', status: 403, title: 'Forbidden', body: {} },
        'forbidden',
      ],
      [{ as: 'card-error', status: 422, body: {} }, 'invalid-input'],
    ] as const) {
      assert.strictEqual(
        connectorRefusal(
          refusalWith({
            code: 'atomic-write-refused',
            refused: refused as Extract<
              RefusalReason,
              { code: 'atomic-write-refused' }
            >['refused'],
          }),
        ).refused,
        code,
        `atomic-write-refused as ${refused.as} at ${refused.status}`,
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
    let access = inProcessRealmAccess(mcpHost(db, readRealm));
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
        assert.strictEqual(
          shed.next,
          'Wait 1 second, then call this tool again.',
          `${call}'s refusal says what to do`,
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

  module('the connection’s rate', function () {
    // One call, then empty for a minute.
    const ONE_CALL = { burst: 1, refillPerMinute: 1 };

    function limitsWith(
      rate: Partial<McpLimits['rate']>,
      store: RateLimitStore = new DBRateLimitStore(db),
    ): McpLimits {
      return {
        rate: { ...DEFAULT_LIMITS.rate, ...rate },
        resultBytes: DEFAULT_LIMITS.resultBytes,
        store,
      };
    }

    async function workspaceUser(name: string) {
      let user = await registerListUser(name);
      await getOrCreateUser(db, user.userId);
      let { realm, grant } = realmsOf(db, `${SERVER}rate-${uuidv4()}`);
      await grant('notes', { [user.userId]: ['read'] });
      await setWorkspaceListOf(user, [realm('notes')]);
      return user;
    }

    function events(lines: { message: string }[]) {
      return lines.flatMap(({ message }) => {
        try {
          let parsed = JSON.parse(message);
          return parsed.event === 'tool-call' ? [] : [parsed];
        } catch {
          return [];
        }
      });
    }

    // A definition the cache holds is one database read; one it doesn't
    // renders the module, which takes a token from the connection's
    // `definition-miss` bucket first.
    test("a type's definition: its fields, inherited and computed ones too, and its declared operations; a miss takes a definition-miss token and a hit none", async function (assert) {
      await registerReadRealm(db);
      writeFileSync(join(readRealmPath, 'pet.gts'), PET_MODULE);
      writeFileSync(join(readRealmPath, 'toy.gts'), PET_MODULE);
      let access = inProcessRealmAccess(
        mcpHost(db, readRealm, limitsWith({ 'definition-miss': ONE_CALL })),
      );
      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      let module = `${READ_REALM}pet`;

      let miss = await access.readDefinition({ module, name: 'Pet' }, reader);
      assert.notOk(isRealmRefusal(miss), JSON.stringify(miss));
      let { data } = miss as {
        data: {
          type: string;
          id: string;
          attributes: {
            module: string;
            name: string;
            kind: string;
            fields: {
              name: string;
              type: string;
              fieldOrCard: { module: string; name: string };
              isPrimitive: boolean;
              isComputed: boolean;
            }[];
            operations: { name: string; base: string }[];
          };
        };
      };
      assert.strictEqual(data.type, 'definition');
      assert.strictEqual(data.id, `${module}/Pet`);
      assert.strictEqual(data.attributes.kind, 'card-def');
      let fields = Object.fromEntries(
        data.attributes.fields.map((field) => [field.name, field]),
      );
      assert.deepEqual(
        {
          type: fields.firstName?.type,
          isPrimitive: fields.firstName?.isPrimitive,
          isComputed: fields.firstName?.isComputed,
        },
        { type: 'contains', isPrimitive: true, isComputed: false },
        'the inherited field',
      );
      assert.true(fields.nickname?.isComputed, 'the computed field');
      assert.strictEqual(fields.tags?.type, 'containsMany', 'the list');
      assert.strictEqual(fields.owner?.type, 'linksTo', 'the link');
      assert.strictEqual(fields.vets?.type, 'linksToMany', 'the links');
      assert.strictEqual(
        fields.owner?.fieldOrCard.name,
        READ_WORKSPACE.typeName,
        'names the card type it links to',
      );
      assert.deepEqual(
        data.attributes.operations.map(({ name, base }) => ({ name, base })),
        [{ name: 'named', base: 'query' }],
        'the declared operation',
      );

      let hit = await access.readDefinition({ module, name: 'Pet' }, reader);
      assert.notOk(
        isRealmRefusal(hit),
        `a hit takes no token: ${JSON.stringify(hit)}`,
      );
      let spelled = await access.readDefinition(
        { module: `${module}.gts`, name: 'Pet' },
        reader,
      );
      assert.notOk(
        isRealmRefusal(spelled),
        `the module's file name reads the same type, from the cache: ${JSON.stringify(spelled)}`,
      );

      let refused = refusalIn(
        await access.readDefinition(
          { module: `${READ_REALM}toy`, name: 'Pet' },
          reader,
        ),
      );
      assert.strictEqual(
        refused.refused,
        'rate-limited',
        'the next miss finds the bucket empty',
      );
    });

    // A definition names a field's type in prefix form when its module is in
    // a realm the server maps a prefix to, as `@cardstack/base/card-api`, so
    // the call takes that spelling (ADR 002 §1.3).
    test('a module named in prefix form is read in the realm the prefix maps to', async function (assert) {
      await registerReadRealm(db);
      writeFileSync(join(readRealmPath, 'pet.gts'), PET_MODULE);
      // The server's network maps the prefix. The realm's own is left as it
      // is, so the realm keys its definitions as it did when it indexed.
      let network = new VirtualNetwork();
      network.addRealmMapping('@mcp-read/', READ_REALM);
      let access = inProcessRealmAccess({
        ...mcpHost(db, readRealm),
        virtualNetwork: network,
      });
      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      let read = await access.readDefinition(
        { module: '@mcp-read/pet', name: 'Pet' },
        reader,
      );
      assert.notOk(isRealmRefusal(read), JSON.stringify(read));
      let { data } = read as unknown as {
        data: {
          id: string;
          attributes: {
            module: string;
            fields: { name: string; fieldOrCard: { module: string } }[];
          };
        };
      };
      assert.strictEqual(
        data.id,
        '@mcp-read/pet/Pet',
        'the answer names the type as the call named it',
      );
      assert.strictEqual(data.attributes.module, '@mcp-read/pet');
      let firstName = data.attributes.fields.find(
        ({ name }) => name === 'firstName',
      );
      assert.true(
        firstName?.fieldOrCard.module.startsWith('@cardstack/base/'),
        `a base field names its type in prefix form: ${firstName?.fieldOrCard.module}`,
      );
      // A prefix no realm here answers to is not found, not refused as a
      // name that isn't a URL.
      let base = refusalIn(
        await access.readDefinition(
          { module: '@cardstack/base/card-api', name: 'StringField' },
          reader,
        ),
      );
      assert.strictEqual(base.refused, 'not-found', base.message);
    });

    // `runInRealm` always names a module in the realm it runs the procedure
    // in, so only a direct call reaches the procedure's own fence: the
    // lookup renders as the realm's owner, so a module elsewhere is refused
    // before the cache is read or a token taken.
    test('the procedure refuses a module outside the realm that runs it, taking no token', async function (assert) {
      let caller = callerOf(READ_REALM_READER, ['boxel:read']);
      let limits = mcpCallLimits(
        caller,
        limitsWith({ 'definition-miss': { burst: 0, refillPerMinute: 0 } }),
      );
      let elsewhere = `${SERVER}elsewhere/pet`;
      try {
        // Elsewhere as it is spelled, and spelled inside the realm.
        for (let module of [elsewhere, `${READ_REALM}../elsewhere/pet`]) {
          let executed = await readRealm.execute(
            readDefinition,
            {
              requester: caller.requester,
              target: { url: `${READ_REALM}pet` },
              input: async () => ({
                codeRef: { module: rri(module), name: 'Pet' },
              }),
              transport: 'mcp',
            },
            limits.step,
          );
          assert.true(isRefusal(executed), JSON.stringify(executed));
          let refused = executed as Refusal;
          assert.strictEqual(refused.reason.code, 'invalid-input', module);
          assert.strictEqual(
            refused.message,
            `${elsewhere} is not in the realm ${READ_REALM}`,
            module,
          );
        }
      } finally {
        limits.release();
      }
    });

    test('a definition not built in time is unavailable, saying when to call again', async function (assert) {
      await registerReadRealm(db);
      writeFileSync(join(readRealmPath, 'pet.gts'), PET_MODULE);
      let access = inProcessRealmAccess(mcpHost(db, readRealm));
      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      // The realm reads through the request path's lookup it hands its
      // operation core: its read of Pet fails as a prerender timing out
      // does.
      let lookup = readRealm.operationCore.definitionLookup as ReturnType<
        typeof requestDefinitionLookup
      >;
      let original = lookup.lookupDefinitionEntry;
      let failing = requestDefinitionLookup({
        lookupDefinition: async () => {
          throw new Error('not read');
        },
        lookupDefinitionEntry: async (codeRef) => {
          if (codeRef.name === 'Pet') {
            throw new FilterRefersToNonexistentTypeError(codeRef, {
              transient: true,
            });
          }
          return await original.call(lookup, codeRef);
        },
      });
      lookup.lookupDefinitionEntry = failing.lookupDefinitionEntry;
      try {
        let refused = refusalIn(
          await access.readDefinition(
            { module: `${READ_REALM}pet`, name: 'Pet' },
            reader,
          ),
        );
        assert.strictEqual(refused.refused, 'unavailable');
        assert.true(
          refused.message.startsWith('Definition not ready'),
          refused.message,
        );
        assert.true(
          /^Call again in \d+ seconds\.$/.test(refused.next ?? ''),
          `says when: ${refused.next}`,
        );
      } finally {
        lookup.lookupDefinitionEntry = original;
      }
    });

    // The first read renders the module and takes the one token; the cached
    // error answers the reads after it without one.
    test('a type whose module fails to load is invalid input, with why, every time it is asked for', async function (assert) {
      await registerReadRealm(db);
      writeFileSync(join(readRealmPath, 'broken.gts'), BROKEN_MODULE);
      let access = inProcessRealmAccess(
        mcpHost(db, readRealm, limitsWith({ 'definition-miss': ONE_CALL })),
      );
      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      for (let attempt of ['first', 'second', 'third']) {
        let refused = refusalIn(
          await access.readDefinition(
            { module: `${READ_REALM}broken`, name: 'Broken' },
            reader,
          ),
        );
        assert.strictEqual(refused.refused, 'invalid-input', `${attempt} read`);
        assert.true(
          refused.message.startsWith(
            `the module ${READ_REALM}broken did not load, so Broken has no definition: `,
          ),
          `${attempt} read: ${refused.message}`,
        );
      }
    });

    // The handler takes each tool call's token through `mcpCallTaker`
    // before the tool runs; that a refused call's tool never runs is the
    // handler's own test.
    test('a connection past its call bucket is refused rate-limited, saying when to call again, and another connection is not', async function (assert) {
      let user = await workspaceUser('mcp-rate');
      let takeCall = mcpCallTaker(limitsWith({ call: ONE_CALL }));
      let caller = callerOf(user.userId, ['boxel:read']);
      assert.strictEqual(await takeCall(caller), undefined, 'the first call');

      let second: unknown;
      let lines = await logLinesDuring([MCP_CHANNEL], async () => {
        second = await takeCall(caller);
      });
      let refusal = refusalIn(second);
      assert.strictEqual(refusal.refused, 'rate-limited');
      assert.strictEqual(
        refusal.message,
        'This connection has made more calls than its limit allows for now.',
      );
      let wait = refusal.retryAfterSeconds;
      let saysWhen = typeof wait === 'number' && wait > 0 && wait <= 60;
      assert.true(saysWhen, `it says when: ${wait}`);
      assert.strictEqual(
        refusal.next,
        `Wait ${wait} seconds, then call this tool again.`,
      );
      assert.deepEqual(events(lines), [
        {
          channel: MCP_CHANNEL,
          event: 'rate-limited',
          bucket: 'call',
          client: 'test-client',
          user: pseudonym(caller.oauthCaller.userId),
          grant: pseudonym(caller.oauthCaller.grantId),
          retryAfterSeconds: wait,
          message: `rate limit: call refused, client test-client, retry after ${wait}s`,
        },
      ]);
      assert.false(
        lines.some(({ message }) => message.includes(user.userId)),
        'the line holds no Matrix ID',
      );

      assert.strictEqual(
        await takeCall(callerOf(user.userId, ['boxel:read'])),
        undefined,
        'the same user through another grant has a bucket of its own',
      );
    });

    // However many procedures a call runs, they take nothing from the call's
    // bucket: the handler took its one token already.
    test("a call's procedures take no token from its connection's call bucket", async function (assert) {
      // A realm this server is registered as, so the search can name it.
      let url = `${SERVER}rate-${uuidv4()}/notes/`;
      let caller = await harness.userWith([{ url, permission: 'read' }], {
        readOnly: true,
      });
      let limits = limitsWith({ call: ONE_CALL });
      assert.strictEqual(
        await mcpCallTaker(limits)(caller),
        undefined,
        "the call's token, which empties the bucket",
      );
      let access = inProcessRealmAccess(mcpHost(db, readRealm, limits));
      let list = await access.listWorkspaces({}, caller);
      assert.false(isRealmRefusal(list), JSON.stringify(list));
      // A search that names no realms lists the workspaces, then searches.
      let search = await access.searchCards({ query: {} }, caller);
      assert.false(isRealmRefusal(search), JSON.stringify(search));
    });

    test('a call whose bucket cannot be read is refused rate-limit-unavailable', async function (assert) {
      let user = await workspaceUser('mcp-rate-unavailable');
      let unreadable: RateLimitStore = {
        async take() {
          return { admitted: false, unavailable: true };
        },
        async peek() {
          throw new Error('not used');
        },
        async spend() {
          throw new Error('not used');
        },
        async budget() {
          throw new Error('not used');
        },
        async refund() {
          return false;
        },
        async unspend() {
          return false;
        },
      };
      let takeCall = mcpCallTaker(limitsWith({}, unreadable));
      let caller = callerOf(user.userId, ['boxel:read']);
      let answer: unknown;
      let lines = await logLinesDuring([MCP_CHANNEL], async () => {
        answer = await takeCall(caller);
      });
      assert.deepEqual(refusalIn(answer), {
        refused: 'rate-limit-unavailable',
        message:
          "This connection's calls could not be counted, so this one was not made.",
        next: 'Try again in a few seconds.',
      });
      assert.deepEqual(
        events(lines).map(({ event, bucket, unavailable }) => ({
          event,
          bucket,
          unavailable,
        })),
        [{ event: 'rate-limited', bucket: 'call', unavailable: true }],
      );
    });

    // A capture names no card here, so it is refused once Clear admits it
    // and before anything renders: the token is taken between the two.
    test('a capture takes from its connection’s capture bucket once Clear admits it', async function (assert) {
      let limits = limitsWith({ capture: ONE_CALL });
      let access = inProcessRealmAccess(mcpHost(db, readRealm, limits));
      let pool = (lines: { message: string }[]) =>
        events(lines)
          .filter(({ bucket }) => bucket === 'capture')
          .map(({ event }) => event);

      let stranger = await logLinesDuring([MCP_CHANNEL], async () => {
        let outcome = await access.capture(
          { realm: READ_REALM },
          callerOf(READ_REALM_STRANGER, ['boxel:read']),
        );
        assert.strictEqual(refusalIn(outcome).refused, 'forbidden');
      });
      assert.deepEqual(pool(stranger), [], 'a refused caller takes nothing');

      let reader = callerOf(READ_REALM_READER, ['boxel:read']);
      let first = await logLinesDuring([MCP_CHANNEL], async () => {
        let outcome = await access.capture({ realm: READ_REALM }, reader);
        assert.strictEqual(refusalIn(outcome).refused, 'invalid-input');
      });
      assert.deepEqual(pool(first), ['prerender-pool-use']);
      let second = await access.capture({ realm: READ_REALM }, reader);
      assert.strictEqual(refusalIn(second).refused, 'rate-limited');
    });

    test('a bucket for the prerender pool is counted apart from calls, and its use is logged', async function (assert) {
      let limits = limitsWith({ call: ONE_CALL, capture: ONE_CALL });
      let caller = callerOf('@mcp-pool:localhost', [
        'boxel:read',
        'boxel:write',
      ]);
      let clearance = mint<BaseClearance>({
        requester: caller.requester,
        effectiveUser: caller.requester.bearer,
        level: 'read',
        transport: 'mcp',
      });
      assert.strictEqual(
        await takeMcpBucket(caller, limits, clearance, 'call'),
        undefined,
      );
      let call = await takeMcpBucket(caller, limits, clearance, 'call');
      assert.strictEqual(
        call?.reason.code,
        'rate-limited',
        'calls are used up',
      );
      let lines = await logLinesDuring([MCP_CHANNEL], async () => {
        assert.strictEqual(
          await takeMcpBucket(caller, limits, clearance, 'capture'),
          undefined,
          'a render still has its own bucket',
        );
      });
      assert.deepEqual(
        events(lines).map(({ event, bucket }) => ({ event, bucket })),
        [{ event: 'prerender-pool-use', bucket: 'capture' }],
      );
      let capture = await takeMcpBucket(caller, limits, clearance, 'capture');
      assert.strictEqual(capture?.reason.code, 'rate-limited');
      assert.strictEqual(
        capture?.message,
        'This connection has made more renders of cards and files than its limit allows for now.',
      );
      assert.strictEqual(
        await takeMcpBucket(caller, limits, clearance, 'definition-miss'),
        undefined,
        'and each prerender bucket is apart from the others',
      );
    });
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
