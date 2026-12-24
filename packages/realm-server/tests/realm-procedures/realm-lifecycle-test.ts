import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  getOrCreateUser,
  insertPermissions,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import type { Target } from '../../realm-procedures/clearance.ts';
import { execute } from '../../realm-procedures/server.ts';
import { anonymousRequester } from '../../realm-procedures/requester.ts';
import { archiveRealm } from '../../realm-procedures/procedures/archive-realm.ts';
import { allocateUnlistedRealmPath } from '../../realm-procedures/procedures/unlisted-realm-path.ts';
import { downloadRealm } from '../../realm-procedures/procedures/download-realm.ts';
import { listCatalogRealms } from '../../realm-procedures/procedures/realm-lists.ts';
import { readPublishProgress } from '../../realm-procedures/procedures/publish-progress.ts';
import { unpublishRealm } from '../../realm-procedures/procedures/unpublish-realm.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { setupDB } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';

// ============================================================================
// The realm lifecycle routes' procedures, run through `execute` as each
// route runs them: Clear, then the work. No server is mounted and no request
// is sent; the realms are permission rows.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

function session(user: string): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: 1_700_000_000,
    limits: {},
  };
}

function oauth(user: string, ceiling: 'read' | 'write'): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'oauth',
    issuedAt: 1_700_000_000,
    oauth: {
      clientId: 'boxel-cli',
      scopes: [ceiling === 'write' ? 'boxel:write' : 'boxel:read'],
      resourceScopes: BOXEL_API.scopes,
    },
    limits: { ceiling },
  };
}

function person(name: string) {
  return `@${name}-${uuidv4()}:localhost`;
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  async function realm(
    permissions: RealmPermissions,
  ): Promise<Extract<Target, { kind: 'realm' }>> {
    let url = `${SERVER}test/${uuidv4()}/`;
    await insertPermissions(db, new URL(url), permissions);
    return {
      kind: 'realm',
      realm: url,
      registry: { id: uuidv4(), diskId: uuidv4(), kind: 'source' },
    };
  }

  // What the work reads beyond Clear's deps: a realm server that has mounted
  // nothing and stores no realm's files.
  function deps() {
    return {
      ...clearedDepsFor(db, SERVER),
      reconciler: {
        mounted: new Map(),
        lookupOrMount: async () => undefined,
      },
      realmsRootPath: '/nonexistent',
    } as any;
  }

  async function run(
    procedure: any,
    requester: Requester,
    target: Target,
    input: unknown = {},
  ): Promise<unknown> {
    let executed = await execute(
      deps(),
      procedure,
      { requester, target, input: async () => input, transport: 'http' },
      noLimits,
    );
    return isRefusal(executed) ? executed : (executed as any).result;
  }

  async function refused(...args: Parameters<typeof run>): Promise<Refusal> {
    let outcome = await run(...args);
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return outcome;
  }

  test('a write-scoped OAuth token archives as its administrator, and the work still refuses a public realm', async function (assert) {
    let owner = person('owner');
    let target = await realm({ [owner]: ['read', 'write'], '*': ['read'] });
    let refusal = await refused(archiveRealm, oauth(owner, 'write'), target);
    assert.deepEqual(refusal.reason, { code: 'unprocessable' });
    assert.strictEqual(
      refusal.message,
      `Realm ${target.realm} is public and cannot be archived`,
    );
    let readOnly = await refused(archiveRealm, oauth(owner, 'read'), target);
    assert.strictEqual(readOnly.reason.code, 'ceiling-exceeded');
  });

  test('a writer by the `users` row neither archives nor unpublishes', async function (assert) {
    let writer = person('writer');
    await getOrCreateUser(db, writer);
    let target = await realm({
      [person('owner')]: ['read', 'write'],
      users: ['read', 'write'],
    });
    let archiving = await refused(archiveRealm, session(writer), target);
    assert.strictEqual(archiving.kind, 'final');
    assert.strictEqual(
      archiving.message,
      `${writer} does not have enough permission to archive realm ${target.realm}`,
    );
    let unpublishing = await refused(unpublishRealm, session(writer), target, {
      publishedRealmURL: 'http://published.example/x/',
    });
    assert.strictEqual(
      unpublishing.message,
      `${writer} does not have enough permission to unpublish this realm`,
    );
  });

  test('the unlisted link path is allocated once, regenerated on request, and only by an administrator', async function (assert) {
    let owner = person('owner');
    let reader = person('reader');
    let target = await realm({
      [owner]: ['read', 'write'],
      [reader]: ['read'],
    });
    let input = { sourceRealmURL: target.realm, regenerate: false };
    let first = (await run(
      allocateUnlistedRealmPath,
      session(owner),
      target,
      input,
    )) as { slug: string; sourceRealmURL: string };
    let again = (await run(
      allocateUnlistedRealmPath,
      session(owner),
      target,
      input,
    )) as { slug: string };
    assert.strictEqual(first.sourceRealmURL, target.realm);
    assert.strictEqual(
      again.slug,
      first.slug,
      'a repeat returns the stored slug',
    );
    let fresh = (await run(allocateUnlistedRealmPath, session(owner), target, {
      ...input,
      regenerate: true,
    })) as { slug: string };
    assert.notStrictEqual(fresh.slug, first.slug, 'regenerating mints another');

    let refusal = await refused(
      allocateUnlistedRealmPath,
      session(reader),
      target,
      input,
    );
    assert.strictEqual(
      refusal.message,
      `${reader} does not have enough permission to allocate an unlisted link for this realm`,
    );
  });

  test('publish progress is read by the source realm’s administrators, in the route’s words for anyone else', async function (assert) {
    let owner = person('owner');
    let reader = person('reader');
    let target = await realm({
      [owner]: ['read', 'write'],
      [reader]: ['read'],
    });
    let input = { publishedRealmURL: 'http://published.example/never/' };
    let progress = (await run(
      readPublishProgress,
      oauth(owner, 'read'),
      target,
      input,
    )) as { phase: string; filesCompleted: number; totalFiles: number };
    assert.ok(['render', 'done'].includes(progress.phase), progress.phase);
    assert.strictEqual(progress.totalFiles, 0);
    let refusal = await refused(
      readPublishProgress,
      session(reader),
      target,
      input,
    );
    assert.deepEqual(refusal.reason, { code: 'forbidden' });
    assert.strictEqual(
      refusal.message,
      `${reader} does not have enough permission to read publish progress for this realm`,
    );
  });

  test('a download is cleared for the realm’s readers and anyone where it is world-readable', async function (assert) {
    let reader = person('reader');
    let stranger = person('stranger');
    let private_ = await realm({ [reader]: ['read'] });
    let open = await realm({ '*': ['read'] });

    let anonymous = await refused(
      downloadRealm,
      anonymousRequester(),
      private_,
    );
    assert.deepEqual(anonymous.reason, { code: 'authentication-required' });
    assert.strictEqual(
      anonymous.message,
      `Authorization required for realm: ${private_.realm}`,
    );
    let forbidden = await refused(downloadRealm, session(stranger), private_);
    assert.strictEqual(
      forbidden.message,
      `Insufficient permissions to read realm: ${private_.realm}`,
    );

    // Cleared, then answered 404 by the work: this server stores no files
    // for either realm.
    for (let [requester, target] of [
      [session(reader), private_],
      [anonymousRequester(), open],
    ] as const) {
      let missing = await refused(downloadRealm, requester, target);
      assert.strictEqual(missing.reason.code, 'not-found');
      assert.strictEqual(
        missing.message,
        `Realm is not stored in realmsRootPath: ${target.realm}`,
      );
    }
  });

  test('the catalog realms are listed for a caller with no credential', async function (assert) {
    let listed = await run(listCatalogRealms, anonymousRequester(), {
      kind: 'caller',
    });
    assert.deepEqual(listed, []);
  });
});
