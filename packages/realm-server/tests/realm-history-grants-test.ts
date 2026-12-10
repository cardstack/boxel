import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { mkdtempSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import type { Test, SuperTest } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { PostgresChangeJournal } from '@cardstack/postgres';
import {
  param,
  query,
  rri,
  SupportedMimeType,
  type Realm,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import {
  createJWT,
  realmConfigCardJSON,
  setupPermissionedRealmCached,
  testRealmURLFor,
  waitUntil,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';

// A realm's policy grants its history operations by naming `RealmPath`,
// narrowed by paths. A caller admitted only through such a grant sees the
// history under the grant's paths, and never the realm's config card or its
// policy card, even under a grant on `/`.

const WAIT = { timeout: 20_000, interval: 50 };
const OPERATIONS = SupportedMimeType.BoxelOperations;
const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};
const REALM_PATH = {
  module: rri('@cardstack/base/realm-path'),
  name: 'RealmPath',
};
const CARD_DEF = { module: rri('@cardstack/base/card-api'), name: 'CardDef' };

module(basename(import.meta.filename), function (hooks) {
  const realmURL = testRealmURLFor('test/');
  const writer = '@writer:localhost';
  const auditor = '@auditor:localhost';
  const stranger = '@stranger:localhost';
  const fileAuditor = '@file-auditor:localhost';
  const reverter = '@reverter:localhost';
  const otherWriter = '@other-writer:localhost';
  // Each may read the realm and not write it; only the first holds a grant.
  const readingAuditor = '@reading-auditor:localhost';
  const reader = '@reader:localhost';
  let historyRoot = mkdtempSync(join(tmpdir(), 'realm-history-grants-'));
  let testRealm: Realm;
  let request: RealmRequest;
  let dbAdapter: PgAdapter;
  let realmsRoot: string;
  let realmId: string;
  let historian: Historian | undefined;

  const policyCard = {
    data: {
      type: 'card',
      attributes: {
        rules: [
          {
            targetType: REALM_PATH,
            grants: [
              {
                operation: 'readHistory',
                paths: ['docs/'],
                where: `actor() == "${auditor}" or actor() == "${readingAuditor}"`,
              },
              {
                operation: 'readAtRevision',
                where: `actor() == "${auditor}"`,
              },
              // A file prefix: `docs/a` the file, never a directory of
              // that name.
              {
                operation: 'readHistory',
                paths: ['docs/a'],
                where: `actor() == "${fileAuditor}"`,
              },
              // Reads the target, which a path doesn't have: left out.
              {
                operation: 'readHistory',
                where: 'instance().title == "x"',
              },
              {
                operation: 'dryRunRevert',
                where: `actor() == "${reverter}"`,
              },
              {
                operation: 'revertHistory',
                where: `actor() == "${reverter}"`,
              },
            ],
          },
          // Not a type that carries history: left out.
          { targetType: CARD_DEF, grants: [{ operation: 'readHistory' }] },
          // A type named RealmPath in the realm's own module carries no
          // history either.
          {
            targetType: {
              module: `${realmURL.href}lookalike/realm-path`,
              name: 'RealmPath',
            },
            grants: [{ operation: 'readHistory' }],
          },
        ],
      },
      meta: { adoptsFrom: REALM_POLICY },
    },
  };

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [writer]: ['read', 'write', 'realm-owner'],
      [otherWriter]: ['read', 'write'],
      [readingAuditor]: ['read'],
      [reader]: ['read'],
    },
    fileSystem: {
      'lookalike/realm-path.gts': `import { BaseDef } from '@cardstack/base/card-api';
export class RealmPath extends BaseDef {}
`,
      'realm.json': realmConfigCardJSON({
        name: 'History',
        policy: `${realmURL.href}policies/main`,
      }),
      'policies/main.json': JSON.stringify(policyCard),
    },
    history: {
      journal: new PostgresChangeJournal(),
      reader: new GitRealmHistoryReader({ historyRoot }),
    },
    onRealmSetup(args: {
      testRealm: Realm;
      request: SuperTest<Test>;
      dbAdapter: PgAdapter;
      dir: { name: string };
    }) {
      testRealm = args.testRealm;
      request = withRealmPath(args.request, realmURL);
      dbAdapter = args.dbAdapter;
      realmsRoot = join(args.dir.name, 'realm_server_1');
    },
  });

  hooks.beforeEach(async function () {
    await rm(historyRoot, { recursive: true, force: true });
    await query(dbAdapter, [
      'INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (',
      param(realmURL.href),
      ", 'source', 'test', '@writer:localhost', false) ON CONFLICT (url) DO NOTHING",
    ]);
    let [row] = await query(dbAdapter, [
      'SELECT id::text AS id FROM realm_registry WHERE url =',
      param(realmURL.href),
    ]);
    realmId = row.id as string;
    await query(dbAdapter, [
      'INSERT INTO realm_history_state (realm_id, enabled) VALUES (',
      param(realmId),
      '::uuid, true) ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
    ]);
    startHistorian();
  });

  function startHistorian() {
    historian = new Historian({
      db: dbAdapter,
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 200,
        expiryMs: 5000,
        holder: 'realm-history-grants-test',
      },
      recording: {
        limits: {
          ...DEFAULT_GROUPING_LIMITS,
          quietPeriodMs: 50,
          maxAgeMs: 200,
        },
        clockGraceMs: 0,
      },
    });
    historian.run().catch(() => {});
  }

  hooks.afterEach(async function () {
    await historian?.stop();
    historian = undefined;
  });

  hooks.after(async function () {
    await rm(historyRoot, { recursive: true, force: true });
  });

  async function recorded() {
    let [last] = await query(dbAdapter, [
      'SELECT max(seq) AS seq FROM realm_change_events WHERE realm_id =',
      param(realmId),
      '::uuid',
    ]);
    await waitUntil(async () => {
      let [state] = await query(dbAdapter, [
        'SELECT cursor_seq FROM realm_history_state WHERE realm_id =',
        param(realmId),
        '::uuid',
      ]);
      return Number(state?.cursor_seq ?? 0) >= Number(last?.seq ?? 0);
    }, WAIT);
  }

  async function write(path: string, content: string) {
    await put(path, content);
    await recorded();
  }

  // Writes a file without waiting for it to be recorded.
  async function put(path: string, content: string, author = writer) {
    let response = await request
      .post(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .set(
        'Authorization',
        `Bearer ${createJWT(
          testRealm,
          author,
          author === writer
            ? ['read', 'write', 'realm-owner']
            : ['read', 'write'],
        )}`,
      )
      .send(content);
    if (response.status !== 204) {
      throw new Error(`writing ${path} answered ${response.status}`);
    }
  }

  function invoke(
    user: string,
    name: string,
    href: string,
    data: Record<string, unknown> = {},
  ) {
    return request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set('Authorization', `Bearer ${createJWT(testRealm, user, [])}`)
      .send(
        JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': name, href, data },
          ],
        }),
      );
  }

  async function answer(
    user: string,
    name: string,
    href: string,
    data: Record<string, unknown> = {},
  ): Promise<Record<string, any>> {
    let response = await invoke(user, name, href, data);
    if (response.status !== 200) {
      throw new Error(`${name} answered ${response.status}: ${response.text}`);
    }
    return response.body['atomic:results'][0];
  }

  test('a grant on RealmPath admits the history operations under its paths', async function (assert) {
    await write('docs/a.txt', 'one\n');
    await write('notes.txt', 'private\n');

    let docs = await answer(auditor, 'readHistory', '/docs/');
    assert.deepEqual(
      docs.revisions.map((r: { message: string }) => r.message.split('\n')[0]),
      ['Add docs/a.txt'],
    );

    let outside = await invoke(auditor, 'readHistory', '/notes.txt');
    // The auditor may not read the realm, so a path no grant admits is
    // answered as not found, as a card no grant admits is.
    assert.strictEqual(
      outside.status,
      404,
      'a path outside the grant is refused',
    );

    let whole = await invoke(auditor, 'readHistory', '/');
    assert.strictEqual(whole.status, 404, 'so is the whole realm');

    let nobody = await invoke(stranger, 'readHistory', '/docs/');
    assert.strictEqual(
      nobody.status,
      404,
      'a caller the grant does not name is refused',
    );
  });

  test('a grant on the file prefix docs/a shows nothing from a directory docs/a', async function (assert) {
    await write('docs/a/b.md', 'inside\n');
    let inside = await invoke(fileAuditor, 'readHistory', '/docs/a/b.md');
    assert.strictEqual(inside.status, 404, 'a file under docs/a is refused');
    let directory = await invoke(fileAuditor, 'readHistory', '/docs/a/');
    assert.strictEqual(directory.status, 404, 'so is the directory docs/a');
  });

  test('a grant on / still never shows the config card or the policy card', async function (assert) {
    await write('docs/a.txt', 'one\n');
    let [revision] = (await answer(auditor, 'readHistory', '/docs/')).revisions;

    // No grant reaches either card, though the grant's paths cover both.
    // The auditor may not read the realm, so each is answered as not found.
    let config = await invoke(auditor, 'readAtRevision', '/realm.json', {
      revision: revision.id,
    });
    assert.strictEqual(config.status, 404, 'the config card is refused');

    let policy = await invoke(
      auditor,
      'readAtRevision',
      '/policies/main.json',
      { revision: revision.id },
    );
    assert.strictEqual(policy.status, 404, 'so is the policy card');

    let root = await answer(auditor, 'readAtRevision', '/', {
      revision: revision.id,
    });
    assert.strictEqual(root.kind, 'directory');
    let names = root.entries.map((entry: { name: string }) => entry.name);
    assert.false(
      names.includes('realm.json'),
      `realm.json is left out: ${names}`,
    );
    assert.true(names.includes('docs'), 'the rest is listed');

    let policies = await answer(auditor, 'readAtRevision', '/policies/', {
      revision: revision.id,
    });
    assert.false(
      policies.entries.some(
        (entry: { name: string }) => entry.name === 'main.json',
      ),
      'the policy card is left out of its directory',
    );

    let ownerView = await request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'readAtRevision',
              href: '/realm.json',
              data: { revision: revision.id },
            },
          ],
        }),
      );
    assert.strictEqual(
      ownerView.body['atomic:results'][0].kind,
      'file',
      'a realm writer reads the config card',
    );
  });

  async function remove(path: string) {
    let response = await request
      .delete(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      );
    if (response.status !== 204) {
      throw new Error(`removing ${path} answered ${response.status}`);
    }
    await recorded();
  }

  async function ownerAnswer(
    name: string,
    href: string,
    data: Record<string, unknown> = {},
  ): Promise<Record<string, any>> {
    let response = await request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': name, href, data },
          ],
        }),
      );
    if (response.status !== 200) {
      throw new Error(`${name} answered ${response.status}: ${response.text}`);
    }
    return response.body['atomic:results'][0];
  }

  function changedPaths(answer: Record<string, any>): string[] {
    return answer.revisions.flatMap(
      (revision: { changes: { path: string }[] }) =>
        revision.changes.map(({ path }) => path),
    );
  }

  test('a superseded write outside the path read is left out of its trailer', async function (assert) {
    await historian?.stop();
    // One group of the writer's: a change under docs/ and one outside it,
    // which another author replaces before it is recorded, so the group's
    // revision lists it as superseded.
    await put('docs/s.txt', 'one\n');
    await put('private/b.txt', 'mine\n');
    await put('private/b.txt', 'theirs\n', otherWriter);
    startHistorian();
    await recorded();

    let ownerView = await request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': 'readHistory', href: '/docs/' },
          ],
        }),
      );
    let [mine] = ownerView.body['atomic:results'][0].revisions;
    assert.deepEqual(
      mine.trailers['Boxel-Superseded'],
      ['private/b.txt'],
      'a realm writer sees the superseded write',
    );

    let [seen] = (await answer(auditor, 'readHistory', '/docs/')).revisions;
    assert.strictEqual(seen.id, mine.id, 'the auditor sees the revision');
    assert.strictEqual(
      seen.trailers['Boxel-Superseded'],
      undefined,
      'but not the write outside docs/',
    );
    assert.strictEqual(seen.message.split('\n')[0], 'Add docs/s.txt');
  });

  test('a capability check judges a history operation on the path the call would read', async function (assert) {
    await write('docs/a.txt', 'one\n');
    let response = await request
      .post('/_capabilities')
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${createJWT(testRealm, auditor, [])}`)
      .send({
        checks: [
          { target: `${realmURL.href}docs/`, operation: 'readHistory' },
          { target: `${realmURL.href}notes.txt`, operation: 'readHistory' },
        ],
      });
    assert.strictEqual(response.status, 200);
    assert.deepEqual(
      response.body.checks.map(({ allowed }: { allowed: boolean }) => allowed),
      [true, false],
      'a directory the grant covers is allowed, as invoking it is',
    );

    let listed = async (
      user: string,
      permissions: RealmPermissions['user'],
    ) => {
      let answer = await request
        .post('/_capabilities')
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, user, permissions)}`,
        )
        .send({
          grantedPaths: [{ type: REALM_PATH, operation: 'readHistory' }],
        });
      assert.strictEqual(answer.status, 200);
      return answer.body.grantedPaths?.[0].paths;
    };
    assert.deepEqual(
      await listed(readingAuditor, ['read']),
      ['docs/'],
      'the paths a grant opens history under are listed',
    );
    assert.strictEqual(
      await listed(reader, ['read']),
      'none',
      'a reader no grant names reads history nowhere',
    );
    assert.strictEqual(
      await listed(writer, ['read', 'write', 'realm-owner']),
      'every',
      'a realm writer reads history everywhere',
    );
    // A caller who may not read the realm is given no list (ADR 038 §1.7).
    assert.strictEqual(await listed(auditor, []), undefined);
  });

  test('every policy card stays hidden, one the pointer never named and one since deleted included', async function (assert) {
    await write('docs/a.txt', 'one\n');
    await write('docs/draft-policy.json', JSON.stringify(policyCard));
    let [added] = (await ownerAnswer('readHistory', '/docs/draft-policy.json'))
      .revisions;
    await write('docs/draft-policy.json', JSON.stringify(policyCard, null, 2));

    let draft = await answer(
      auditor,
      'readAtRevision',
      '/docs/draft-policy.json',
      {
        revision: added.id,
      },
    );
    assert.strictEqual(draft.kind, 'path-not-found-at-revision');
    assert.strictEqual(draft.content, undefined, 'no content is answered');

    let docs = await answer(auditor, 'readHistory', '/docs/');
    assert.deepEqual(
      changedPaths(docs),
      ['docs/a.txt'],
      'its revisions are left out of the history',
    );

    let page = await answer(auditor, 'readHistory', '/docs/', { limit: 1 });
    assert.deepEqual(
      changedPaths(page),
      ['docs/a.txt'],
      'a page past revisions the caller may not see is still filled',
    );
    assert.false(page.hasMore, 'and says when nothing follows');

    await remove('docs/draft-policy.json');
    let deleted = await answer(
      auditor,
      'readAtRevision',
      '/docs/draft-policy.json',
      {
        revision: added.id,
      },
    );
    assert.strictEqual(
      deleted.kind,
      'path-not-found-at-revision',
      'a deleted policy card is judged by what it held then',
    );
  });

  test('a filtered read leaves out the ids and counts that may name hidden writes', async function (assert) {
    let response = await request
      .post('/docs/c.txt')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .set('X-Boxel-Logging-Correlation-Id', 'grants-test-write')
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      )
      .send('three\n');
    assert.strictEqual(response.status, 204);
    await recorded();

    let [owner] = (await ownerAnswer('readHistory', '/docs/c.txt')).revisions;
    assert.deepEqual(
      owner.trailers['Boxel-Correlation-Ids'],
      ['grants-test-write'],
      'a realm writer sees the ids',
    );
    let [granted] = (await answer(auditor, 'readHistory', '/docs/c.txt'))
      .revisions;
    for (let trailer of [
      'Boxel-Correlation-Ids',
      'Boxel-Operation-Ids',
      'Boxel-Write-Count',
    ]) {
      assert.strictEqual(
        granted.trailers[trailer],
        undefined,
        `${trailer} is left out`,
      );
    }
    assert.strictEqual(granted.message.split('\n')[0], 'Add docs/c.txt');
  });

  async function revertEvents(): Promise<number> {
    let [row] = await query(dbAdapter, [
      'SELECT count(*)::int AS count FROM realm_change_events WHERE realm_id =',
      param(realmId),
      "::uuid AND intent->>'kind' = 'revert'",
    ]);
    return Number(row.count);
  }

  test('a grant of revertHistory reverts the files under its paths', async function (assert) {
    await write('docs/a.txt', 'one\n');
    let [target] = (await answer(auditor, 'readHistory', '/docs/')).revisions;
    await write('docs/a.txt', 'two\n');

    let preview = await answer(reverter, 'dryRunRevert', '/docs/', {
      revision: target.id,
    });
    assert.deepEqual(
      preview.plan.map(({ path }: { path: string }) => path),
      ['docs/a.txt'],
    );
    let reverted = await answer(reverter, 'revertHistory', '/docs/', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(reverted.kind, 'reverted');
    assert.strictEqual(await revertEvents(), 1);

    let nobody = await invoke(stranger, 'revertHistory', '/docs/', {
      revision: target.id,
      force: true,
    });
    assert.strictEqual(
      nobody.status,
      404,
      'a caller no grant names is refused',
    );
  });

  test('a revert that would restore the policy card is refused whole, and the restore authorizes nothing', async function (assert) {
    await write('docs/a.txt', 'one\n');
    let [target] = (await answer(auditor, 'readHistory', '/docs/')).revisions;
    await write('docs/a.txt', 'two\n');
    // The same policy, spelled differently, so a revert of the realm would
    // write the policy card back.
    await write('policies/main.json', JSON.stringify(policyCard, null, 2));

    // The reverter may not read the realm, so each refusal is answered as
    // not found.
    let preview = await invoke(reverter, 'dryRunRevert', '/', {
      revision: target.id,
    });
    assert.strictEqual(preview.status, 404, 'the dry run is refused');
    let refused = await invoke(reverter, 'revertHistory', '/', {
      revision: target.id,
      force: true,
    });
    assert.strictEqual(refused.status, 404, 'so is the revert');
    let docs = await request
      .get('/docs/a.txt')
      .set('Accept', SupportedMimeType.CardSource)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, writer, ['read', 'write', 'realm-owner'])}`,
      );
    assert.strictEqual(docs.text, 'two\n', 'no file in the plan changed');
    assert.strictEqual(await revertEvents(), 0, 'nothing was journaled');
  });

  test('the compile leaves out grants that cannot apply, with an issue', async function (assert) {
    let policy = await testRealm.getCompiledPolicy();
    let codes = (policy?.issues ?? []).map(
      ({ code, path }) => `${code} ${path}`,
    );
    assert.true(
      codes.includes('path-grant-reads-target rules[0].grants[3].where'),
      `a RealmPath grant reading the target is left out: ${codes}`,
    );
    assert.true(
      codes.includes('unknown-operation rules[1].grants[0].operation'),
      `a CardDef rule can't grant readHistory: ${codes}`,
    );
    assert.true(
      codes.includes('unknown-operation rules[2].grants[0].operation'),
      `a look-alike RealmPath can't grant readHistory: ${codes}`,
    );
  });
});
