import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, type Realm } from '@cardstack/runtime-common';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import { checkTool } from '@cardstack/mcp-server/src/tools/check';
import {
  CHECK_NEXT,
  CHECK_NEXT_MANY,
} from '@cardstack/mcp-server/src/write-check';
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
// realm: writes made with client request ids are checked, by their workspace
// and those ids, through the realm's report on those writes in one call, their
// dependents included. The report itself is `indexing-errors-test.ts`'s ("a
// report on one write"); this is the tool and the access together.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}check/`;
const WRITER = '@mcp-check-writer:localhost';
const OUTSIDER = '@mcp-check-outsider:localhost';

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
    callId: 'test-call',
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

  // `boxel_check` as `/mcp` runs it for `caller`.
  async function check(caller: RealmServerMcpCaller, writeIds: string[]) {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/check', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    let realmAccess = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
    let result = await checkTool.call(
      { workspace: REALM, writeIds },
      caller,
      {},
      {
        realmAccess,
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Infinity,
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

  test("a write whose indexing hasn't started in the workspace checks pending, and says to check the workspace it went to", async function (assert) {
    let answer = await check(callerOf(WRITER, ['boxel:write']), [
      'check-never-written',
    ]);
    assert.strictEqual(answer.checks, 'pending', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT['not-started']);
  });

  test('several writes are checked in one call, a write whose indexing ran in another workspace among them', async function (assert) {
    await realm.write(
      'pet.gts',
      `
        import { CardDef } from "@cardstack/base/card-api";
        export class Pet extends CardDef {}
      `,
      { clientRequestId: 'multi-clean' },
    );
    await realm.write('person.gts', BROKEN_PERSON, {
      clientRequestId: 'multi-broken',
    });
    // The index job another workspace's write queued, as its realm records it.
    let elsewhere = indexingConcurrencyGroup(`${SERVER}elsewhere/`);
    await query(db, [
      `INSERT INTO jobs (job_type, concurrency_group, lane_family, timeout, priority, args, status, result, finished_at) VALUES ('incremental-index',`,
      param(`${elsewhere}#user:${WRITER}`),
      `,`,
      param(elsewhere),
      `, 600, 10,`,
      param(
        JSON.stringify({
          realmURL: `${SERVER}elsewhere/`,
          changes: [],
          coalescedCallers: [
            {
              waiterId: 'waiter-0',
              clientRequestId: 'multi-elsewhere',
              urls: [],
              clientAuthored: null,
              initiatedBy: WRITER,
              announcesPass: false,
            },
          ],
        }),
      ),
      `::jsonb, 'resolved',`,
      param(
        JSON.stringify({
          invalidations: [`${SERVER}elsewhere/a.json`],
          ignoreData: {},
          stats: {},
          phaseTimings: {},
        }),
      ),
      `::jsonb, NOW())`,
    ]);

    let answer = await check(callerOf(WRITER, ['boxel:write']), [
      'multi-clean',
      'multi-broken',
      'multi-elsewhere',
    ]);
    assert.strictEqual(answer.checks, 'errors', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT_MANY.errors);
    assert.deepEqual(answer.writes, [
      { writeId: 'multi-clean', checks: 'ok' },
      { writeId: 'multi-broken', checks: 'errors' },
      { writeId: 'multi-elsewhere', checks: 'pending', cause: 'not-started' },
    ]);
    let urls = (answer.errors as { attributes: { url: string } }[]).map(
      (finding) => finding.attributes.url,
    );
    assert.ok(
      urls.some((url) => url.startsWith(`${REALM}person-1`)),
      `the card adopting from the broken module is listed: ${JSON.stringify(urls)}`,
    );
    assert.ok(
      urls.every((url) => url.startsWith(`${REALM}person`)),
      `nothing the other writes indexed is listed: ${JSON.stringify(urls)}`,
    );
  });

  test("a caller who can't read the workspace is refused with the realm's code", async function (assert) {
    await realm.write('person-1.json', person('Kiwi'), {
      clientRequestId: 'check-unreadable',
    });
    let answer = await check(callerOf(OUTSIDER, ['boxel:read']), [
      'check-unreadable',
    ]);
    assert.strictEqual(answer.refused, 'forbidden', JSON.stringify(answer));
  });
});
