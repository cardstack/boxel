import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname, join } from 'path';
import { mkdtempSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import type { Test, SuperTest } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { PostgresChangeJournal } from '@cardstack/postgres';
import {
  computeContentHash,
  param,
  query,
  SupportedMimeType,
  type Realm,
} from '@cardstack/runtime-common';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import { sweepKind } from '@cardstack/realm-historian/src/sweeper';
import { v4 as uuidv4 } from 'uuid';
import { isRealmRefusal } from '@cardstack/mcp-server/src/realm-access';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';
import {
  createJWT,
  realmConfigCardJSON,
  setupPermissionedRealmCached,
  testRealmURLFor,
  waitUntil,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';

// Reverting a path to an earlier revision through `/_operations`:
// `dryRunRevert` previews the plan and `revertHistory` applies it as one
// write, which realm-historian records as a revision of its own. The realm
// server reads the repos realm-historian writes, and realm-historian runs
// in-process against the test database, as it runs beside the realm server.

const WAIT = { timeout: 20_000, interval: 50 };
const OPERATIONS = SupportedMimeType.BoxelOperations;
// History keeps only the size of a file larger than this.
const SIZE_ONLY_ABOVE = 2048;

module(basename(import.meta.filename), function (hooks) {
  const realmURL = testRealmURLFor('test/');
  const writer = '@writer:localhost';
  const reader = '@reader:localhost';
  let historyRoot = mkdtempSync(join(tmpdir(), 'realm-history-revert-'));
  let testRealm: Realm;
  let request: RealmRequest;
  let dbAdapter: PgAdapter;
  let realmsRoot: string;
  let realmId: string;
  let historian: Historian | undefined;

  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [writer]: ['read', 'write'],
      [reader]: ['read'],
    },
    fileSystem: {},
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
    realmId = await register();
  });

  hooks.afterEach(async function () {
    await stopHistorian();
  });

  hooks.after(async function () {
    await rm(historyRoot, { recursive: true, force: true });
  });

  // Registers the test realm as the realm server's registry would, with its
  // recording on. The realm's files are `test/` under the realms root.
  async function register(): Promise<string> {
    await query(dbAdapter, [
      'INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (',
      param(realmURL.href),
      ", 'source', 'test', '@writer:localhost', false) ON CONFLICT (url) DO NOTHING",
    ]);
    let [row] = await query(dbAdapter, [
      'SELECT id::text AS id FROM realm_registry WHERE url =',
      param(realmURL.href),
    ]);
    let id = row.id as string;
    await query(dbAdapter, [
      'INSERT INTO realm_history_state (realm_id, enabled) VALUES (',
      param(id),
      '::uuid, true) ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
    ]);
    return id;
  }

  function startHistorian() {
    historian = new Historian({
      db: dbAdapter,
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      // Sweeps a realm as soon as one is asked for (see `sweptIn`).
      background: { kinds: [sweepKind({ db: dbAdapter, pollEveryMs: 50 })] },
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 200,
        expiryMs: 5000,
        holder: 'realm-history-revert-test',
      },
      recording: {
        limits: {
          ...DEFAULT_GROUPING_LIMITS,
          quietPeriodMs: 50,
          maxAgeMs: 200,
        },
        clockGraceMs: 0,
        sizeOnlyAboveBytes: SIZE_ONLY_ABOVE,
      },
    });
    historian.run().catch(() => {});
  }

  async function stopHistorian() {
    await historian?.stop();
    historian = undefined;
  }

  async function cursor(): Promise<number> {
    let [row] = await query(dbAdapter, [
      'SELECT cursor_seq FROM realm_history_state WHERE realm_id =',
      param(realmId),
      '::uuid',
    ]);
    return Number(row?.cursor_seq ?? 0);
  }

  async function lastSeq(): Promise<number> {
    let [row] = await query(dbAdapter, [
      'SELECT max(seq) AS seq FROM realm_change_events WHERE realm_id =',
      param(realmId),
      '::uuid',
    ]);
    return Number(row?.seq ?? 0);
  }

  // Waits until realm-historian has recorded every write the journal holds.
  async function recorded() {
    let last = await lastSeq();
    await waitUntil(async () => (await cursor()) >= last, WAIT);
  }

  // Writes each file in turn, waiting for each to be recorded as a revision
  // of its own.
  async function writeRecorded(files: [string, string | null][]) {
    for (let [path, content] of files) {
      if (content === null) {
        await remove(path);
      } else {
        await write(path, content);
      }
      await recorded();
    }
  }

  function auth(user: string, permissions: ('read' | 'write')[]) {
    return `Bearer ${createJWT(testRealm, user, permissions)}`;
  }

  async function write(path: string, content: string) {
    let response = await request
      .post(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .set('Authorization', auth(writer, ['read', 'write']))
      .send(content);
    if (response.status !== 204) {
      throw new Error(`writing ${path} answered ${response.status}`);
    }
  }

  async function remove(path: string) {
    let response = await request
      .delete(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', auth(writer, ['read', 'write']));
    if (response.status !== 204) {
      throw new Error(`removing ${path} answered ${response.status}`);
    }
  }

  function operations(
    name: string,
    href: string,
    data: Record<string, unknown> = {},
    opts: { user?: string; permissions?: ('read' | 'write')[] } = {},
  ) {
    return request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set(
        'Authorization',
        auth(opts.user ?? writer, opts.permissions ?? ['read', 'write']),
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': name, href, data },
          ],
        }),
      );
  }

  async function history(
    name: string,
    href: string,
    data: Record<string, unknown> = {},
  ): Promise<Record<string, any>> {
    let response = await operations(name, href, data);
    if (response.status !== 200) {
      throw new Error(`${name} answered ${response.status}: ${response.text}`);
    }
    return response.body['atomic:results'][0];
  }

  async function onDisk(path: string): Promise<string | undefined> {
    let response = await request
      .get(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', auth(writer, ['read', 'write']));
    return response.status === 200 ? response.text : undefined;
  }

  async function revertEvents(): Promise<Record<string, any>[]> {
    return (await query(dbAdapter, [
      'SELECT intent, changes FROM realm_change_events WHERE realm_id =',
      param(realmId),
      "::uuid AND intent->>'kind' = 'revert' ORDER BY seq",
    ])) as Record<string, any>[];
  }

  async function latest(path: string): Promise<Record<string, any>> {
    let [revision] = (await history('readHistory', path)).revisions;
    return revision;
  }

  function changes(answer: Record<string, any>) {
    return answer.plan.map(
      ({ path, action }: { path: string; action: string }) =>
        `${action} ${path}`,
    );
  }

  test('dryRunRevert plans a file, a directory and the whole realm against disk, and writes nothing', async function (assert) {
    startHistorian();
    await writeRecorded([
      ['docs/a.txt', 'first\n'],
      ['docs/gone.txt', 'deleted later\n'],
    ]);
    let target = await latest('/');
    await writeRecorded([
      ['docs/a.txt', 'second\n'],
      ['docs/gone.txt', null],
      ['docs/new.txt', 'created later\n'],
    ]);
    await stopHistorian();
    // Not recorded yet: the plan reads disk, not the repo's HEAD.
    await write('docs/a.txt', 'third\n');
    let seq = await lastSeq();

    let file = await history('dryRunRevert', '/docs/a.txt', {
      revision: target.id,
    });
    assert.strictEqual(file.kind, 'revert-plan');
    assert.deepEqual(changes(file), ['write docs/a.txt']);
    assert.true(
      file.plan[0].diff.includes('-third'),
      `the diff runs from what is on disk: ${file.plan[0].diff}`,
    );
    assert.true(
      file.plan[0].diff.includes('+first'),
      'to the content at the revision',
    );
    assert.strictEqual(typeof file.previewToken, 'string');
    assert.strictEqual(file.pending.length, 1, 'the pending write is listed');

    let docs = await history('dryRunRevert', '/docs/', {
      revision: target.id,
    });
    assert.deepEqual(changes(docs), [
      'write docs/a.txt',
      'create docs/gone.txt',
      'delete docs/new.txt',
    ]);
    let realm = await history('dryRunRevert', '/', { revision: target.id });
    assert.deepEqual(changes(realm), changes(docs));

    assert.strictEqual(await onDisk('docs/a.txt'), 'third\n');
    assert.strictEqual(await onDisk('docs/gone.txt'), undefined);
    assert.strictEqual(await lastSeq(), seq, 'the journal is unchanged');

    let missing = await history('dryRunRevert', '/docs/', {
      revision: 'f'.repeat(64),
    });
    assert.strictEqual(missing.kind, 'revision-not-found');
  });

  test('revertHistory applies the plan as one write that history records as a revert', async function (assert) {
    startHistorian();
    await writeRecorded([
      ['docs/a.txt', 'first\n'],
      ['docs/gone.txt', 'deleted later\n'],
    ]);
    let target = await latest('/');
    await writeRecorded([
      ['docs/a.txt', 'second\n'],
      ['docs/gone.txt', null],
      ['docs/new.txt', 'created later\n'],
      ['elsewhere.txt', 'left alone\n'],
    ]);
    let preview = await history('dryRunRevert', '/docs/', {
      revision: target.id,
    });

    let reverted = await history('revertHistory', '/docs/', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(reverted.kind, 'reverted');
    assert.deepEqual(
      reverted.changes.map(
        ({ path, action }: { path: string; action: string }) =>
          `${action} ${path}`,
      ),
      changes(preview),
    );
    assert.strictEqual(await onDisk('docs/a.txt'), 'first\n');
    assert.strictEqual(
      await onDisk('docs/gone.txt'),
      'deleted later\n',
      'a deleted file is created again',
    );
    assert.strictEqual(
      await onDisk('docs/new.txt'),
      undefined,
      'a file created after the revision is removed',
    );
    assert.strictEqual(await onDisk('elsewhere.txt'), 'left alone\n');

    let events = await revertEvents();
    assert.strictEqual(events.length, 1, 'one change event');
    assert.deepEqual(events[0].intent, {
      kind: 'revert',
      revision: target.id,
      path: 'docs/',
      forced: false,
    });

    await recorded();
    let revision = await latest('/docs/');
    assert.strictEqual(
      revision.message.split('\n')[0],
      `Revert docs/ to ${target.id.slice(0, 7)}`,
    );
    assert.deepEqual(revision.trailers['Boxel-Revert-Of'], [target.id]);
    assert.deepEqual(revision.trailers['Boxel-Revert-Forced'], ['false']);

    let again = await history('dryRunRevert', '/docs/', {
      revision: target.id,
    });
    assert.deepEqual(again.plan, [], 'nothing is left to revert');
    let empty = await history('revertHistory', '/docs/', {
      revision: target.id,
      previewToken: again.previewToken,
    });
    assert.deepEqual(empty.changes, []);
    assert.strictEqual(
      (await revertEvents()).length,
      1,
      'a revert that changes nothing records nothing',
    );
  });

  test('one revert undoes a platform rewrite of several files, and only that', async function (assert) {
    startHistorian();
    await writeRecorded([
      ['a.txt', 'a, by hand\n'],
      ['docs/b.txt', 'b, by hand\n'],
      ['docs/untouched.txt', 'not rewritten\n'],
    ]);
    let before = await latest('/');

    let { written } = await testRealm.rewriteFiles([
      {
        path: 'a.txt',
        content: 'a, rewritten\n',
        baseContentHash: computeContentHash('a, by hand\n'),
      },
      {
        path: 'docs/b.txt',
        content: 'b, rewritten\n',
        baseContentHash: computeContentHash('b, by hand\n'),
      },
    ]);
    assert.deepEqual(
      written.map(({ path }) => path),
      ['a.txt', 'docs/b.txt'],
    );
    await recorded();

    let [rewrite, previous] = (await history('readHistory', '/')).revisions;
    assert.strictEqual(rewrite.author, 'boxel-system');
    assert.strictEqual(previous.id, before.id, 'the rewrite is one revision');

    let preview = await history('dryRunRevert', '/', { revision: before.id });
    assert.deepEqual(changes(preview), ['write a.txt', 'write docs/b.txt']);
    await history('revertHistory', '/', {
      revision: before.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(await onDisk('a.txt'), 'a, by hand\n');
    assert.strictEqual(await onDisk('docs/b.txt'), 'b, by hand\n');
    assert.strictEqual(await onDisk('docs/untouched.txt'), 'not rewritten\n');
  });

  test('a change under the path after the preview answers 409, unless the revert is forced', async function (assert) {
    startHistorian();
    await writeRecorded([['docs/a.txt', 'first\n']]);
    let target = await latest('/');
    await writeRecorded([['docs/a.txt', 'second\n']]);

    let preview = await history('dryRunRevert', '/docs/', {
      revision: target.id,
    });
    await write('docs/a.txt', 'someone else\n');
    let changed = await operations('revertHistory', '/docs/', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(changed.status, 409, 'a pinned file changed');

    preview = await history('dryRunRevert', '/docs/', { revision: target.id });
    await write('docs/b.txt', 'a new file\n');
    let created = await operations('revertHistory', '/docs/', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(created.status, 409, 'a file was created under it');
    assert.strictEqual(await onDisk('docs/a.txt'), 'someone else\n');
    assert.deepEqual(await revertEvents(), [], 'nothing was reverted');

    let other = await operations('revertHistory', '/docs/a.txt', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(other.status, 400, "another revert's token is refused");
    let none = await operations('revertHistory', '/docs/', {
      revision: target.id,
    });
    assert.strictEqual(none.status, 400, 'the token is required');

    let forced = await history('revertHistory', '/docs/', {
      revision: target.id,
      force: true,
    });
    assert.true(forced.forced);
    assert.strictEqual(await onDisk('docs/a.txt'), 'first\n');
    assert.strictEqual(await onDisk('docs/b.txt'), undefined);
    await recorded();
    let revision = await latest('/docs/');
    assert.deepEqual(revision.trailers['Boxel-Revert-Forced'], ['true']);
  });

  // Writes a file straight to the realm's directory, as a deploy's rsync
  // does, and has realm-historian sweep the realm, which keeps only the size
  // of a file larger than `SIZE_ONLY_ABOVE`.
  async function sweptIn(path: string, content: string) {
    let file = join(realmsRoot, 'test', path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    await query(dbAdapter, [
      'UPDATE realm_history_state SET sweep_requested_at = clock_timestamp() WHERE realm_id =',
      param(realmId),
      '::uuid',
    ]);
    await waitUntil(async () => {
      let [row] = await query(dbAdapter, [
        'SELECT last_swept_at >= sweep_requested_at AS swept FROM realm_history_state WHERE realm_id =',
        param(realmId),
        '::uuid',
      ]);
      return row?.swept === true;
    }, WAIT);
  }

  test('a file history kept only the size of is listed as not restorable and left alone', async function (assert) {
    startHistorian();
    let big = 'x'.repeat(SIZE_ONLY_ABOVE + 1);
    await writeRecorded([['media/small.txt', 'small\n']]);
    await sweptIn('media/big.txt', big);
    let target = await latest('/');
    let then = await history('readAtRevision', '/media/big.txt', {
      revision: target.id,
    });
    assert.strictEqual(then.kind, 'content-not-kept', 'history kept its size');
    let replaced = 'y'.repeat(SIZE_ONLY_ABOVE + 1);
    await writeRecorded([
      ['media/big.txt', replaced],
      ['media/small.txt', 'changed\n'],
    ]);

    let preview = await history('dryRunRevert', '/media/', {
      revision: target.id,
    });
    assert.deepEqual(changes(preview), ['write media/small.txt']);
    assert.deepEqual(preview.warnings.notRestorable, [
      { path: 'media/big.txt', size: big.length, reason: 'content-not-kept' },
    ]);
    await history('revertHistory', '/media/', {
      revision: target.id,
      previewToken: preview.previewToken,
    });
    assert.strictEqual(await onDisk('media/small.txt'), 'small\n');
    assert.strictEqual(
      await onDisk('media/big.txt'),
      replaced,
      'the size-only file is untouched',
    );
  });

  test('the dry run warns of a restored card linking to one that will not exist', async function (assert) {
    startHistorian();
    let card = (links: Record<string, string>) =>
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          relationships: Object.fromEntries(
            Object.entries(links).map(([field, self]) => [
              field,
              { links: { self } },
            ]),
          ),
        },
      });
    await writeRecorded([
      ['links/friend.json', card({})],
      [
        'links/a.json',
        // `./a%zz` keeps its malformed escape through `new URL`.
        card({ friend: './friend', missing: './never', bad: './a%zz' }),
      ],
    ]);
    let target = await latest('/');
    await writeRecorded([
      ['links/a.json', null],
      ['links/friend.json', null],
    ]);

    let preview = await history('dryRunRevert', '/links/', {
      revision: target.id,
    });
    assert.deepEqual(changes(preview), [
      'create links/a.json',
      'create links/friend.json',
    ]);
    assert.deepEqual(
      preview.warnings.brokenLinks,
      [{ from: 'links/a.json', to: 'links/never.json' }],
      'a link the same plan restores is not broken',
    );
    assert.strictEqual(
      typeof (preview.warnings.incomplete ?? false),
      'boolean',
    );
  });

  test('the dry run pairs each card left alone with the removed card it links to', async function (assert) {
    startHistorian();
    let card = JSON.stringify({ data: { type: 'card', attributes: {} } });
    await writeRecorded([['seed.txt', 'seed\n']]);
    let target = await latest('/');
    await writeRecorded([
      ['team/a.json', card],
      ['team/b.json', card],
      ['other/c.json', card],
    ]);
    // What the index records of `other/c` linking to `team/a` alone, which
    // is all the dry run reads of the links into what it removes.
    await dbAdapter.execute(
      `UPDATE boxel_index SET deps = $1::jsonb WHERE url = $2`,
      {
        bind: [
          JSON.stringify([`${realmURL.href}team/a`]),
          `${realmURL.href}other/c.json`,
        ],
      },
    );
    let [{ count }] = (await query(dbAdapter, [
      'SELECT count(*)::int AS count FROM boxel_index WHERE url =',
      param(`${realmURL.href}other/c.json`),
    ])) as { count: number }[];
    if (count === 0) {
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, deps)
         VALUES ($1, $2, 'instance', 1, $3, $4::jsonb)`,
        {
          bind: [
            `${realmURL.href}other/c.json`,
            `${realmURL.href}other/c`,
            realmURL.href,
            JSON.stringify([`${realmURL.href}team/a`]),
          ],
        },
      );
    }

    let preview = await history('dryRunRevert', '/team/', {
      revision: target.id,
    });
    assert.deepEqual(changes(preview), [
      'delete team/a.json',
      'delete team/b.json',
    ]);
    assert.deepEqual(
      preview.warnings.brokenLinks,
      [{ from: 'other/c.json', to: 'team/a.json' }],
      'c links only to a, so removing b breaks nothing of it',
    );
  });

  test('a caller who may only read the realm is refused, and a revert travels alone', async function (assert) {
    startHistorian();
    await writeRecorded([['docs/a.txt', 'first\n']]);
    let target = await latest('/');
    await writeRecorded([['docs/a.txt', 'second\n']]);
    for (let name of ['dryRunRevert', 'revertHistory']) {
      let refused = await operations(
        name,
        '/docs/',
        { revision: target.id, force: true },
        { user: reader, permissions: ['read'] },
      );
      assert.strictEqual(refused.status, 403, `${name} needs write`);
    }
    let batched = await request
      .post('/_operations')
      .set('Accept', OPERATIONS)
      .set('Content-Type', OPERATIONS)
      .set('Authorization', auth(writer, ['read', 'write']))
      .send(
        JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'revertHistory',
              href: '/docs/',
              data: { revision: target.id, force: true },
            },
            {
              op: 'invoke',
              'boxel:name': 'readHistory',
              href: '/docs/',
              data: {},
            },
          ],
        }),
      );
    assert.strictEqual(batched.status, 400, 'a revert is sent on its own');
    assert.strictEqual(await onDisk('docs/a.txt'), 'second\n');
  });

  test("an app connected with OAuth may not revert the realm's policy settings, as it may not update them", async function (assert) {
    startHistorian();
    let open = realmConfigCardJSON({ config: { mode: 'open' } });
    let closed = realmConfigCardJSON({ config: { mode: 'closed' } });
    await writeRecorded([['realm.json', open]]);
    let target = await latest('/');
    await writeRecorded([['realm.json', closed]]);
    let revert = {
      op: 'invoke',
      'boxel:name': 'revertHistory',
      href: `${realmURL.href}realm.json`,
      data: { revision: target.id, force: true },
    };

    // The revert as `/mcp` sends it for a token of the same writer.
    let server = new URL('/', realmURL).href;
    let mcp = buildRegistry(server).find(
      (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
    ) as OAuthResource;
    let scopes = ['boxel:read', 'boxel:write'];
    let oauthCaller = {
      user: writer,
      userId: uuidv4(),
      grantId: uuidv4(),
      clientId: 'test-client',
      scopes,
      grantCreatedAt: 1_700_000_000,
    };
    let access = inProcessRealmAccess(
      inProcessHostFor(dbAdapter, server, async (url) =>
        String(url).startsWith(testRealm.url) ? testRealm : undefined,
      ),
    );
    let refused = await access.runOperations(
      {
        realm: realmURL.href,
        mode: 'write',
        writeId: uuidv4(),
        body: { 'boxel:operations': [revert] },
      },
      {
        scopes,
        oauthCaller,
        requester: requesterFromOAuthCaller(oauthCaller, mcp),
        callId: 'test-call',
      },
    );
    assert.true(isRealmRefusal(refused), JSON.stringify(refused));
    if (isRealmRefusal(refused)) {
      assert.strictEqual(refused.refused, 'forbidden');
      assert.true(
        refused.message.includes('connected with OAuth'),
        refused.message,
      );
    }
    let mode = async () =>
      JSON.parse((await onDisk('realm.json')) ?? '{}').data?.attributes?.config
        ?.mode;
    assert.strictEqual(await mode(), 'closed', 'nothing reverted');

    let reverted = await history('revertHistory', revert.href, revert.data);
    assert.strictEqual(
      reverted.kind,
      'reverted',
      'the same revert in a session of its own is made',
    );
    assert.strictEqual(await mode(), 'open');
  });
});
