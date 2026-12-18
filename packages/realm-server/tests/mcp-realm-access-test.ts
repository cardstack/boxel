import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
const { writeFileSync } = fsExtra;
import { v4 as uuidv4 } from 'uuid';
import {
  DBRateLimitStore,
  getOrCreateUser,
  param,
  query,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import { createAutomationRun } from '@cardstack/runtime-common/automation-runs';
import { ri, rri } from '@cardstack/runtime-common/realm-identifiers';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  REFUSAL_REASON_CODES,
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
import type { McpTool } from '@cardstack/mcp-server/src/types';
import {
  inMemoryWriteLog,
  noWrites,
  type WriteLog,
} from '@cardstack/mcp-server/src/write-log';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import {
  connectorRefusal,
  inProcessRealmAccess,
  mcpCallTaker,
  type InProcessRealmAccessHost,
} from '../lib/mcp-realm-access.ts';
import { takeMcpBucket, type McpLimits } from '../lib/mcp-limits.ts';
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

// ============================================================================
// The realm server's in-process `RealmAccess` (`lib/mcp-realm-access.ts`),
// held to the contract every implementation keeps
// (`@cardstack/mcp-server/src/realm-access-contract`), with one realm
// mounted, the contract's read workspace: the access is called as the
// connector's tools call it, with the requester the `/mcp` controller would
// build. Then what the contract can't reach: the procedure's refusals, which
// no token that reaches the tool can cause.
// ============================================================================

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
  'person.gts': `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    export class Person extends CardDef {
      @field firstName = contains(StringField);
      @field greeting = contains(StringField, {
        computeVia: function (this: Person) {
          return 'Hello, ' + this.firstName;
        },
      });
    }
  `,
  [`${READ_WORKSPACE.card}.json`]: JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName: READ_WORKSPACE.firstName },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  }),
  [`${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`]:
    READ_WORKSPACE.fileContent,
};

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
      'prerenderModule',
      'capture',
    ],
    async readWorkspace() {
      await registerReadRealm(db);
      return {
        url: READ_REALM,
        reader: callerOf(READ_REALM_READER, ['boxel:read']),
        stranger: callerOf(READ_REALM_STRANGER, ['boxel:read']),
        readOnlyWriter: callerOf(READ_REALM_WRITER, ['boxel:read']),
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

  // The read tools over this access, on a card the realm indexed: the
  // `/mcp` end-to-end module (`mcp-read-card-test.ts`) serves its realm at
  // port 0, where the stack's renderer can't index a card.
  async function callTool(
    tool: McpTool<RealmServerMcpCaller>,
    args: Record<string, unknown>,
    caller: RealmServerMcpCaller,
    writes: WriteLog<RealmServerMcpCaller> = noWrites(),
  ) {
    let result = await tool.call(
      args,
      caller,
      {},
      {
        realmAccess: inProcessRealmAccess(mcpHost(db, readRealm)),
        writes,
        limits: DEFAULT_LIMITS,
      },
    );
    return result as {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
  }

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
    let writes = inMemoryWriteLog<RealmServerMcpCaller>({
      connectionOf: () => 'grant',
    });
    writes.record(writer, writeId, { workspace: READ_REALM });

    let read = await callTool(
      readCardTool,
      { url: card, afterWrite: writeId },
      writer,
      writes,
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

  test('fetch answers a card as its JSON with both versions, and a file as its text with its version', async function (assert) {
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
    assert.strictEqual(id, card);
    assert.strictEqual(url, card);
    let json = JSON.parse(text) as { attributes: Record<string, unknown> };
    assert.strictEqual(json.attributes.firstName, READ_WORKSPACE.firstName);
    assert.strictEqual(typeof metadata.etag, 'string');
    assert.strictEqual(
      metadata.contentVersion,
      computeContentHash(READ_REALM_FILES[`${READ_WORKSPACE.card}.json`]),
    );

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

  // A read takes no more of a file than a result can hold
  // (`readBytesWithin`), whether it names no `maxBytes` or one past that.
  test('a read takes at most what a result can hold, whatever maxBytes it asks for', async function (assert) {
    let resultBytes = 2048;
    let ceiling = readBytesWithin(resultBytes);
    writeFileSync(join(readRealmPath, 'long.txt'), 'a'.repeat(ceiling * 2));
    let access = inProcessRealmAccess(
      mcpHost(db, readRealm, {
        rate: DEFAULT_LIMITS.rate,
        resultBytes,
        store: new DBRateLimitStore(db),
      }),
    );
    let reader = callerOf(READ_REALM_READER, ['boxel:read']);
    for (let maxBytes of [undefined, ceiling * 3]) {
      let read = await access.readFile(
        { url: `${READ_REALM}long.txt`, maxBytes },
        reader,
      );
      if (isRealmRefusal(read)) {
        assert.ok(false, `refused: ${read.message}`);
        continue;
      }
      assert.strictEqual(
        read.content.length,
        ceiling,
        `maxBytes ${maxBytes}: cut at the ceiling`,
      );
      assert.true(read.truncated, `maxBytes ${maxBytes}: says it was cut`);
    }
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

  // A module check runs code the caller chose under the user's permissions,
  // which only a tab token could hold to the grant (ADR 021 §1.5): Clear
  // refuses every `/mcp` caller before the prerenderer is asked, whatever the
  // connection's scopes.
  test('refuses a module check for a read or a write connection, without rendering', async function (assert) {
    await registerReadRealm(db);
    let rendered: string[] = [];
    let access = inProcessRealmAccess({
      ...mcpHost(db, readRealm),
      prerenderer: {
        async prerenderModule(args) {
          rendered.push(args.url);
          throw new Error('a refused module check never renders');
        },
        async prerenderVisit() {
          throw new Error('not used by a module check');
        },
        async runCommand() {
          throw new Error('not used by a module check');
        },
      },
    });
    for (let scopes of [['boxel:read'], ['boxel:read', 'boxel:write']]) {
      let refusal = refusalIn(
        await access.prerenderModule(
          { url: `${READ_REALM}person.gts` },
          callerOf(READ_REALM_READER, scopes),
        ),
      );
      assert.strictEqual(
        refusal.refused,
        'render-credential-unavailable',
        scopes.join(' '),
      );
      assert.true(
        refusal.message.includes('render'),
        `the refusal says why: ${refusal.message}`,
      );
    }
    assert.deepEqual(rendered, [], 'the prerenderer is never asked');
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
        data?: { id?: string };
      };
      ids.push(outcome.data?.id);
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
      unprocessable: 'invalid-input',
      'too-early': 'unavailable',
      'card-write-refused': 'version-conflict',
      'run-staged': 'invalid-input',
      'index-unavailable': 'unavailable',
      'rate-limited': 'rate-limited',
      'count-unavailable': 'rate-limit-unavailable',
      overloaded: 'unavailable',
      'operation-refused': 'not-found',
      'invalid-query': 'invalid-input',
      'invalid-capability-check': 'invalid-input',
      'connect-session-dead': 'authentication-required',
      'render-credential-unavailable': 'render-credential-unavailable',
    };
    for (let code of REFUSAL_REASON_CODES) {
      let reason = (
        code === 'insufficient-scope' || code === 'ceiling-exceeded'
          ? { code, scope: ['boxel:write'] }
          : code === 'rate-limited' || code === 'overloaded'
            ? { code, retryAfterSeconds: 5 }
            : code === 'operation-refused' ||
                code === 'invalid-capability-check'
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
