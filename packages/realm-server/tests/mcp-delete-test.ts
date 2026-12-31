import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, type Realm } from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import {
  isRealmRefusal,
  type RealmAccess,
} from '@cardstack/mcp-server/src/realm-access';
import { deleteTool } from '@cardstack/mcp-server/src/tools/delete';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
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
// `boxel_delete` over the realm server's in-process access, against a mounted
// realm with a card type and a card of it: a card removed by its own etag
// (card `DELETE`) and by its file's version (source `DELETE`), a module
// removed with the cards that use it named by the check, and a stale version
// or a retry refused on each route. The tool through `/mcp` with a provider
// token is `mcp-delete-endpoint-test.ts`'s.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}delete/`;
const WRITER = '@mcp-delete-writer:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const PERSON = `import { contains, field, CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Person extends CardDef {
  @field firstName = contains(StringField);
}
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

function writerCaller(): RealmServerMcpCaller {
  let scopes = ['boxel:read', 'boxel:write'];
  let oauthCaller = {
    user: WRITER,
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

  async function access(): Promise<RealmAccess<RealmServerMcpCaller>> {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/delete', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    return inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
  }

  // The file's version, as `fetch` gives it.
  async function fileVersionOf(path: string): Promise<string> {
    let read = await (
      await access()
    ).readFile({ url: `${REALM}${path}` }, writerCaller());
    if (isRealmRefusal(read) || !read.version) {
      throw new Error(`no version for ${path}: ${JSON.stringify(read)}`);
    }
    return read.version;
  }

  // The card's etag, as `boxel_read_card` gives it.
  async function cardEtagOf(path: string): Promise<string> {
    let read = await (
      await access()
    ).readCard({ url: `${REALM}${path}` }, writerCaller());
    if (isRealmRefusal(read) || !('etag' in read) || !read.etag) {
      throw new Error(`no etag for ${path}: ${JSON.stringify(read)}`);
    }
    return read.etag;
  }

  async function remove(args: Record<string, unknown>) {
    let result = await deleteTool.call(
      { workspace: REALM, ...args },
      writerCaller(),
      {},
      {
        realmAccess: await access(),
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
      },
    );
    return result.structuredContent as Record<string, any>;
  }

  async function exists(path: string): Promise<boolean> {
    let read = await (
      await access()
    ).readFile({ url: `${REALM}${path}` }, writerCaller());
    return !isRealmRefusal(read);
  }

  test('a card removed by the etag boxel_read_card gave is removed, and a retry is refused', async function (assert) {
    let etag = await cardEtagOf('person-1');
    let answer = await remove({ path: 'person-1', etag });
    assert.strictEqual(answer.refused, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.saved, [
      { path: 'person-1.json', requested: 'person-1' },
    ]);
    assert.strictEqual(answer.checks, 'ok', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT.ok);
    assert.false(await exists('person-1.json'));

    let retry = await remove({ path: 'person-1', etag });
    assert.ok(
      ['not-found', 'version-conflict'].includes(retry.refused),
      JSON.stringify(retry),
    );
    assert.ok(/earlier attempt removed it/.test(retry.next), retry.next);
  });

  test("a card removed by its file's version is removed", async function (assert) {
    let answer = await remove({
      path: 'person-1.json',
      etag: await fileVersionOf('person-1.json'),
    });
    assert.strictEqual(answer.refused, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.saved, [{ path: 'person-1.json' }]);
    assert.false(await exists('person-1.json'));
  });

  test('a module removed by its version checks errors naming the card that used it', async function (assert) {
    let answer = await remove({
      path: 'person.gts',
      etag: await fileVersionOf('person.gts'),
    });
    assert.strictEqual(answer.refused, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.saved, [{ path: 'person.gts' }]);
    assert.strictEqual(answer.checks, 'errors', JSON.stringify(answer));
    let urls = (answer.errors as { attributes: { url: string } }[]).map(
      (finding) => finding.attributes.url,
    );
    assert.ok(
      urls.some((url) => url.startsWith(`${REALM}person-1`)),
      `the card adopting from the module is listed: ${JSON.stringify(urls)}`,
    );
    assert.false(await exists('person.gts'));
  });

  test('a version that has moved is refused version-conflict on either route, and nothing is removed', async function (assert) {
    let staleCard = await cardEtagOf('person-1');
    let staleFile = await fileVersionOf('person-1.json');
    await realm.write('person-1.json', person('Paper'));
    for (let etag of [staleCard, staleFile]) {
      let answer = await remove({ path: 'person-1', etag });
      assert.strictEqual(
        answer.refused,
        'version-conflict',
        JSON.stringify(answer),
      );
    }
    assert.true(await exists('person-1.json'));
  });
});
