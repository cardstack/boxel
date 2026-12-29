import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  archiveRealm as markArchived,
  getOrCreateUser,
  insertPermissions,
  param,
  query,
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
import {
  archiveRealm,
  unarchiveRealm,
} from '../../realm-procedures/procedures/archive-realm.ts';
import { listArchivedRealms } from '../../realm-procedures/procedures/archived-realms.ts';
import { deleteRealm } from '../../realm-procedures/procedures/delete-realm.ts';
import {
  publishRealm,
  publishRealmOverride,
} from '../../realm-procedures/procedures/publish-realm.ts';
import { findRealmEventRooms } from '../../realm-procedures/procedures/realm-event-rooms.ts';
import { allocateUnlistedRealmPath } from '../../realm-procedures/procedures/unlisted-realm-path.ts';
import { downloadRealm } from '../../realm-procedures/procedures/download-realm.ts';
import {
  listCatalogRealms,
  listPublicRealms,
} from '../../realm-procedures/procedures/realm-lists.ts';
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

  test('a world-readable realm is neither archived nor restored, and only an administrator restores or deletes', async function (assert) {
    let owner = person('owner');
    let writer = person('writer');
    await getOrCreateUser(db, writer);
    let open = await realm({ [owner]: ['read', 'write'], '*': ['read'] });
    let restoring = await refused(unarchiveRealm, session(owner), open);
    assert.deepEqual(restoring.reason, { code: 'unprocessable' });
    assert.strictEqual(
      restoring.message,
      `Realm ${open.realm} is public and cannot be unarchived`,
    );

    let shared = await realm({
      [owner]: ['read', 'write'],
      users: ['read', 'write'],
    });
    let unarchiving = await refused(unarchiveRealm, session(writer), shared);
    assert.strictEqual(
      unarchiving.message,
      `${writer} does not have enough permission to unarchive realm ${shared.realm}`,
    );
    let deleting = await refused(deleteRealm, session(writer), shared);
    assert.strictEqual(deleting.kind, 'final');
    assert.strictEqual(
      deleting.message,
      `${writer} does not have enough permission to delete this realm`,
    );
  });

  test('the archived realms are listed for the user who administers them', async function (assert) {
    let owner = person('owner');
    let archived = await realm({ [owner]: ['read', 'write'] });
    await realm({ [owner]: ['read', 'write'] });
    await markArchived(db, new URL(archived.realm));
    let listed = (await run(listArchivedRealms, oauth(owner, 'read'), {
      kind: 'caller',
    })) as { url: string; name: string }[];
    assert.deepEqual(
      listed.map(({ url, name }) => ({ url, name })),
      [
        {
          url: archived.realm,
          name: new URL(archived.realm).pathname.split('/').filter(Boolean)[1],
        },
      ],
    );
    let stranger = (await run(listArchivedRealms, session(person('other')), {
      kind: 'caller',
    })) as unknown[];
    assert.deepEqual(stranger, []);
  });

  test('a publish asks for administration, and the override mode for write alone', async function (assert) {
    let writer = person('writer');
    await getOrCreateUser(db, writer);
    let target = await realm({
      [person('owner')]: ['read', 'write'],
      users: ['read', 'write'],
    });
    let input = {
      sourceRealmURL: target.realm,
      publishedRealmURL: 'http://published.example/x/',
      sessionRoom: undefined,
    };
    let refusal = await refused(publishRealm, session(writer), target, input);
    assert.deepEqual(refusal.reason, { code: 'forbidden' });
    assert.strictEqual(
      refusal.message,
      `${writer} does not have enough permission to publish this realm`,
    );
    // Cleared, then refused by the work: no override domain is configured
    // for this realm, so the override mode doesn't run.
    await assert.rejects(
      run(publishRealmOverride, session(writer), target, input),
      /not on .* override domain/,
    );
  });

  test('an administrator unpublishes a published realm, which leaves the registry', async function (assert) {
    let owner = person('owner');
    let source = await realm({ [owner]: ['read', 'write'] });
    let publishedURL = `http://published.example/${uuidv4()}/`;
    let diskId = uuidv4();
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url, pinned) VALUES (`,
      param(publishedURL),
      `, 'published',`,
      param(diskId),
      `,`,
      param(owner),
      `,`,
      param(source.realm),
      `, false)`,
    ]);
    let unpublished = (await run(
      unpublishRealm,
      oauth(owner, 'write'),
      source,
      {
        publishedRealmURL: publishedURL,
      },
    )) as {
      published: { url: string; disk_id: string; source_url: string };
    };
    assert.strictEqual(unpublished.published.url, publishedURL);
    assert.strictEqual(unpublished.published.disk_id, diskId);
    assert.strictEqual(unpublished.published.source_url, source.realm);
    let rows = await query(db, [
      `SELECT url FROM realm_registry WHERE url =`,
      param(publishedURL),
    ]);
    assert.strictEqual(rows.length, 0, 'the published realm is unregistered');
  });

  test('an unpublish names a copy of the realm it was cleared for', async function (assert) {
    let owner = person('owner');
    let mine = await realm({ [owner]: ['read', 'write'] });
    let theirs = await realm({ [person('other')]: ['read', 'write'] });
    let publishedURL = `http://published.example/${uuidv4()}/`;
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url, pinned) VALUES (`,
      param(publishedURL),
      `, 'published',`,
      param(uuidv4()),
      `, 'other',`,
      param(theirs.realm),
      `, false)`,
    ]);
    await assert.rejects(
      run(unpublishRealm, session(owner), mine, {
        publishedRealmURL: publishedURL,
      }),
      /is not published from the realm unpublishRealm was cleared for/,
    );
    let rows = await query(db, [
      `SELECT url FROM realm_registry WHERE url =`,
      param(publishedURL),
    ]);
    assert.strictEqual(rows.length, 1, 'the other realm’s copy stays');
  });

  test('the public realms are listed for a signed-in user', async function (assert) {
    let open = await realm({ '*': ['read'] });
    let closed = await realm({ [person('owner')]: ['read', 'write'] });
    for (let { realm: url } of [open, closed]) {
      await query(db, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (`,
        param(url),
        `, 'source',`,
        param(uuidv4()),
        `, 'owner', false)`,
      ]);
    }
    let listed = (await run(listPublicRealms, session(person('reader')), {
      kind: 'caller',
    })) as { url: string }[];
    assert.deepEqual(
      listed.map(({ url }) => url),
      [open.realm],
    );
    let anonymous = await refused(listPublicRealms, anonymousRequester(), {
      kind: 'caller',
    });
    assert.strictEqual(anonymous.reason.code, 'authentication-required');
  });

  test('a world-readable realm has no realm event room to answer', async function (assert) {
    let open = await realm({ '*': ['read'] });
    let found = await run(
      findRealmEventRooms,
      session(person('reader')),
      { kind: 'caller' },
      { realms: [open.realm] },
    );
    assert.deepEqual(found, {
      rooms: {},
      watched: [],
      capped: [],
      failed: false,
    });
  });

  test('a download is cleared for a reader granted through the `users` row only once they have an account', async function (assert) {
    let caller = person('member');
    let target = await realm({
      [person('owner')]: ['read', 'write'],
      users: ['read'],
    });
    let withoutAccount = await refused(downloadRealm, session(caller), target);
    assert.deepEqual(withoutAccount.reason, { code: 'forbidden' });
    await getOrCreateUser(db, caller);
    // Cleared, then answered 404 by the work: this server stores no files.
    let withAccount = await refused(downloadRealm, session(caller), target);
    assert.strictEqual(withAccount.reason.code, 'not-found');
  });

  test('an archived realm is downloaded by nobody, in the route’s words', async function (assert) {
    let reader = person('reader');
    let private_ = await realm({ [reader]: ['read'] });
    let open = await realm({ '*': ['read'] });
    await markArchived(db, new URL(private_.realm));
    await markArchived(db, new URL(open.realm));
    let signedIn = await refused(downloadRealm, session(reader), private_);
    assert.deepEqual(signedIn.reason, { code: 'forbidden' });
    assert.strictEqual(
      signedIn.message,
      `Insufficient permissions to read realm: ${private_.realm}`,
    );
    let anonymous = await refused(downloadRealm, anonymousRequester(), open);
    assert.deepEqual(anonymous.reason, { code: 'authentication-required' });
    assert.strictEqual(
      anonymous.message,
      `Authorization required for realm: ${open.realm}`,
    );
  });
});
