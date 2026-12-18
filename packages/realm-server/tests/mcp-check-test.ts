import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, type Realm } from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { checkTool } from '@cardstack/mcp-server/src/tools/check';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
import { inMemoryWriteLog } from '@cardstack/mcp-server/src/write-log';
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
  ensureMatrixAdminUser,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_check` over the realm server's in-process access, against a mounted
// realm: a write made with a client request id, recorded in the connection's
// write log, is checked through the realm's report on that one write, its
// dependents included. The report itself is `indexing-errors-test.ts`'s ("a
// report on one write"); this is the tool, the log and the access together.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}check/`;
const WRITER = '@mcp-check-writer:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const PERSON = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Person extends CardDef {
    @field firstName = contains(StringField);
  }
`;

// A module whose class no longer exists: every card adopting from it fails to
// index.
const BROKEN_PERSON = `
  import { CardDef } from "@cardstack/base/card-api";
  export class SomeoneElse extends CardDef {}
`;

function person(firstName: string): string {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  });
}

function callerOf(
  user: string,
  scopes: readonly string[],
): RealmServerMcpCaller {
  let oauthCaller = {
    user,
    userId: uuidv4(),
    grantId: uuidv4(),
    clientId: 'test-client',
    scopes,
    grantCreatedAt: 1_700_000_000,
  };
  return {
    scopes,
    oauthCaller,
    requester: requesterFromOAuthCaller(oauthCaller, MCP),
  };
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: {
      'person.gts': PERSON,
      'person-1.json': person('Mango'),
    },
    onRealmSetup: ({ dbAdapter, testRealm }) => {
      db = dbAdapter;
      realm = testRealm;
    },
  });

  // `boxel_check` as `/mcp` runs it for `caller`, with the writes `recorded`
  // in the connection's log.
  async function check(
    caller: RealmServerMcpCaller,
    writeIds: string[],
    recorded: string[] = writeIds,
  ) {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/check', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    let writes = inMemoryWriteLog<RealmServerMcpCaller>({
      connectionOf: (c) => c.oauthCaller.grantId,
    });
    for (let writeId of recorded) {
      writes.record(caller, writeId, { workspace: REALM });
    }
    let realmAccess = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
    let result = await checkTool.call(
      { writeIds },
      caller,
      {},
      {
        realmAccess,
        writes,
        limits: DEFAULT_LIMITS,
      },
    );
    return result.structuredContent as Record<string, any>;
  }

  test('a card write that indexed cleanly checks ok', async function (assert) {
    await realm.write('person-1.json', person('Paper'), {
      clientRequestId: 'check-clean',
    });
    let answer = await check(callerOf(WRITER, ['boxel:write']), [
      'check-clean',
    ]);
    assert.deepEqual(answer, {
      indexed: true,
      checks: 'ok',
      next: CHECK_NEXT.ok,
      writes: [{ writeId: 'check-clean', checks: 'ok' }],
    });
  });

  test('a module write that breaks the cards using it checks errors, listing those cards', async function (assert) {
    await realm.write('person.gts', BROKEN_PERSON, {
      clientRequestId: 'check-broken',
    });
    let answer = await check(callerOf(WRITER, ['boxel:write']), [
      'check-broken',
    ]);
    assert.strictEqual(answer.checks, 'errors', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT.errors);
    let urls = (answer.errors as { attributes: { url: string } }[]).map(
      (finding) => finding.attributes.url,
    );
    assert.ok(
      urls.some((url) => url.startsWith(`${REALM}person-1`)),
      `the card adopting from the module is listed: ${JSON.stringify(urls)}`,
    );
  });

  test("a write whose indexing hasn't started checks pending, and says the content may be unchanged", async function (assert) {
    let answer = await check(callerOf(WRITER, ['boxel:write']), [
      'check-never-written',
    ]);
    assert.strictEqual(answer.checks, 'pending', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT['not-started']);
  });

  test("a writeId this connection didn't make isn't found", async function (assert) {
    await realm.write('person-1.json', person('Kiwi'), {
      clientRequestId: 'check-elsewhere',
    });
    let caller = callerOf(WRITER, ['boxel:write']);
    let answer = await check(caller, ['check-elsewhere'], []);
    assert.strictEqual(answer.refused, 'not-found');
  });
});
