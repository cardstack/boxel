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
  SupportedMimeType,
  type Realm,
} from '@cardstack/runtime-common';
import {
  setHistoryReadSink,
  type HistoryReadEvent,
} from '@cardstack/runtime-common/card-operations';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import {
  createJWT,
  setupPermissionedRealmCached,
  testRealmServerMatrixUserId,
  testRealmURLFor,
  waitUntil,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';

// Reading a realm's history through `/_operations`: `readHistory` lists the
// revisions that changed a path, `readAtRevision` reads a file or a directory
// as it was, and both say how far recording has got. The realm server reads
// the repos realm-historian writes, and realm-historian runs in-process
// against the test database, as it runs beside the realm server.

const WAIT = { timeout: 20_000, interval: 50 };
const OPERATIONS = SupportedMimeType.BoxelOperations;

module(basename(import.meta.filename), function () {
  module('with a history reader', function (hooks) {
    const realmURL = testRealmURLFor('test/');
    const writer = '@writer:localhost';
    const reader = '@reader:localhost';
    let historyRoot = mkdtempSync(join(tmpdir(), 'realm-history-read-'));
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
        // A user the test Matrix server has a profile for.
        [testRealmServerMatrixUserId]: ['read', 'write'],
      },
      fileSystem: {},
      history: {
        journal: new PostgresChangeJournal(),
        // Small enough that a test can pass the per-file cap and the budget.
        reader: new GitRealmHistoryReader({
          historyRoot,
          maxDiffBytesPerFile: 4096,
          diffBudgetBytes: 8192,
        }),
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
      setHistoryReadSink(undefined);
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
        lease: {
          shardCount: 1,
          taskCount: 1,
          renewMs: 200,
          expiryMs: 5000,
          holder: 'realm-history-read-test',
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

    async function write(path: string, content: string, author = writer) {
      let response = await request
        .post(`/${path}`)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Content-Type', 'text/plain;charset=UTF-8')
        .set('Authorization', auth(author, ['read', 'write']))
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
        throw new Error(
          `${name} answered ${response.status}: ${response.text}`,
        );
      }
      return response.body['atomic:results'][0];
    }

    function subjects(answer: Record<string, any>): string[] {
      return answer.revisions.map(
        (revision: { message: string }) => revision.message.split('\n')[0],
      );
    }

    test('readHistory lists the revisions under a path, newest first, a page at a time', async function (assert) {
      startHistorian();
      await writeRecorded([
        ['docs/a.txt', 'one\n'],
        ['docs/b.txt', 'two\n'],
        ['notes.txt', 'three\n'],
        ['docs/a.txt', 'one, again\n'],
      ]);

      let realm = await history('readHistory', '/');
      assert.strictEqual(realm.kind, 'history');
      assert.strictEqual(realm.path, '/');
      let all = subjects(realm);
      assert.true(all.length >= 4, `every revision is listed: ${all}`);

      let docs = await history('readHistory', '/docs/');
      assert.strictEqual(docs.path, 'docs/');
      assert.deepEqual(
        subjects(docs),
        ['Update docs/a.txt', 'Add docs/b.txt', 'Add docs/a.txt'],
        'only the revisions under the directory, newest first',
      );

      let file = await history('readHistory', '/docs/a.txt');
      assert.deepEqual(subjects(file), ['Update docs/a.txt', 'Add docs/a.txt']);
      let [latest] = file.revisions;
      assert.strictEqual(latest.author, writer, 'the writer is the author');
      assert.true(
        latest.changes[0].diff.includes('+one, again'),
        'the change carries its diff',
      );

      let first = await history('readHistory', '/docs/', { limit: 1 });
      assert.deepEqual(subjects(first), ['Update docs/a.txt']);
      assert.true(first.hasMore, 'a page that stops early says more follow');
      let second = await history('readHistory', '/docs/', {
        limit: 2,
        before: first.revisions[0].id,
      });
      assert.deepEqual(subjects(second), ['Add docs/b.txt', 'Add docs/a.txt']);

      let tooMany = await operations('readHistory', '/', { limit: 501 });
      assert.strictEqual(tooMany.status, 400, 'a limit above 500 is refused');
    });

    test("an answer names its authors' display names from their Matrix profiles", async function (assert) {
      startHistorian();
      await write('authored.txt', 'one\n', testRealmServerMatrixUserId);
      await recorded();
      let answer = await history('readHistory', '/authored.txt');
      assert.strictEqual(
        answer.revisions[0].author,
        testRealmServerMatrixUserId,
      );
      assert.strictEqual(
        typeof answer.authors[testRealmServerMatrixUserId],
        'string',
        `the author's display name is read: ${JSON.stringify(answer.authors)}`,
      );
    });

    test('every answer says how far recording has got, and lists the writes still pending', async function (assert) {
      startHistorian();
      await writeRecorded([['pending.txt', 'recorded\n']]);
      await stopHistorian();
      await write('pending.txt', 'not yet recorded\n');

      let before = await history('readHistory', '/pending.txt');
      assert.strictEqual(before.recordedThrough, await cursor());
      assert.strictEqual(before.pending.length, 1, 'the write is pending');
      assert.strictEqual(before.pending[0].author, writer);
      assert.strictEqual(before.pending[0].channel, 'api');
      assert.deepEqual(before.pending[0].paths, ['pending.txt']);
      assert.deepEqual(subjects(before), ['Add pending.txt']);

      let elsewhere = await history('readHistory', '/docs/');
      assert.deepEqual(
        elsewhere.pending,
        [],
        'a write elsewhere is not listed',
      );

      startHistorian();
      await recorded();
      let after = await history('readHistory', '/pending.txt');
      assert.deepEqual(
        after.pending,
        [],
        'once recorded it is no longer pending',
      );
      assert.deepEqual(subjects(after), [
        'Update pending.txt',
        'Add pending.txt',
      ]);
    });

    test('readAtRevision reads a file, a directory and a deleted file as they were', async function (assert) {
      startHistorian();
      await writeRecorded([
        ['docs/a.txt', 'first\n'],
        ['docs/b.txt', 'other\n'],
      ]);
      let [added] = (await history('readHistory', '/docs/b.txt')).revisions;
      await writeRecorded([
        ['docs/a.txt', 'second\n'],
        ['docs/b.txt', null],
      ]);

      let file = await history('readAtRevision', '/docs/a.txt', {
        revision: added.id,
      });
      assert.strictEqual(file.kind, 'file');
      assert.strictEqual(file.content, 'first\n', 'the content it had then');
      assert.false(file.binary);

      let deleted = await history('readAtRevision', '/docs/b.txt', {
        revision: added.id,
      });
      assert.strictEqual(deleted.content, 'other\n', 'a deleted file is read');

      let listing = await history('readAtRevision', '/docs/', {
        revision: added.id,
      });
      assert.strictEqual(listing.kind, 'directory');
      assert.deepEqual(
        listing.entries.map((entry: { name: string }) => entry.name).sort(),
        ['a.txt', 'b.txt'],
      );

      let [latest] = (await history('readHistory', '/docs/')).revisions;
      let gone = await history('readAtRevision', '/docs/b.txt', {
        revision: latest.id,
      });
      assert.strictEqual(gone.kind, 'path-deleted-at-revision');

      let range = await history('readAtRevision', '/docs/a.txt', {
        revision: added.id,
        range: { start: 1, length: 3 },
      });
      assert.strictEqual(
        Buffer.from(range.content, 'base64').toString(),
        'irs',
        'a range answers part of the file',
      );

      let missing = await history('readAtRevision', '/docs/a.txt', {
        revision: 'f'.repeat(40),
      });
      assert.strictEqual(missing.kind, 'revision-not-found');

      await writeRecorded([['notes.d/inside.txt', 'inside\n']]);
      let [dotted] = (await history('readHistory', '/notes.d/')).revisions;
      let asFile = await history('readAtRevision', '/notes.d', {
        revision: dotted.id,
      });
      assert.strictEqual(
        asFile.kind,
        'path-not-found-at-revision',
        'a directory named without its trailing slash is not a file',
      );
      let asDirectory = await history('readAtRevision', '/notes.d/', {
        revision: dotted.id,
      });
      assert.strictEqual(asDirectory.kind, 'directory');
    });

    test('a caller who may only read the realm is refused, and a read-only batch carries neither', async function (assert) {
      startHistorian();
      await writeRecorded([['secret.txt', 'v1\n']]);
      for (let name of ['readHistory', 'readAtRevision']) {
        let refused = await operations(
          name,
          '/secret.txt',
          { revision: 'HEAD' },
          { user: reader, permissions: ['read'] },
        );
        assert.strictEqual(refused.status, 403, `${name} needs write`);

        let queried = await operations(name, '/secret.txt', {
          revision: 'HEAD',
        }).set('X-HTTP-Method-Override', 'QUERY');
        assert.strictEqual(
          queried.status,
          400,
          `${name} is refused in a QUERY batch`,
        );
      }
    });

    test('each read is recorded with its latency and size', async function (assert) {
      startHistorian();
      await writeRecorded([['telemetry.txt', 'hello\n']]);
      let events: HistoryReadEvent[] = [];
      setHistoryReadSink((event) => events.push(event));
      await history('readHistory', '/telemetry.txt');
      assert.strictEqual(events.length, 1);
      let [event] = events;
      assert.strictEqual(event.operation, 'readHistory');
      assert.strictEqual(event.outcome, 'history');
      assert.strictEqual(event.revisions, 1);
      assert.true(event.responseBytes > 0);
      assert.true(event.durationMs >= 0);
    });

    test('status D lists deletions, and a deleted card is read by its id', async function (assert) {
      startHistorian();
      // Resolving a card's id to its file is path math, so the file needn't
      // hold a card, and a plain one keeps rendering out of the test.
      let note = JSON.stringify({ note: 'a note' });
      await writeRecorded([
        ['cards/note.json', note],
        ['cards/keep.txt', 'kept\n'],
        ['cards/note.json', null],
      ]);

      let deletions = await history('readHistory', '/cards/', { status: 'D' });
      assert.deepEqual(subjects(deletions), ['Delete cards/note.json']);

      let byId = await history('readHistory', '/cards/note');
      assert.deepEqual(
        subjects(byId),
        ['Delete cards/note.json', 'Add cards/note.json'],
        "the card's id names its file, with no index row behind it",
      );
      assert.strictEqual(byId.revisions[0].changes[0].status, 'D');
    });

    test('a diff past the per-file cap or the budget is left out and says so', async function (assert) {
      startHistorian();
      let big = (label: string) =>
        Array.from(
          { length: 60 },
          (_, i) => `${label} line ${i} ${'x'.repeat(30)}`,
        )
          .join('\n')
          .concat('\n');
      await writeRecorded([
        ['diffs/huge.txt', big('huge').repeat(3)],
        ['diffs/one.txt', big('one')],
        ['diffs/two.txt', big('two')],
        ['diffs/three.txt', big('three')],
        ['diffs/four.txt', big('four')],
      ]);

      let huge = await history('readHistory', '/diffs/huge.txt');
      let [change] = huge.revisions[0].changes;
      assert.strictEqual(
        change.diff,
        undefined,
        'no diff past the per-file cap',
      );
      assert.strictEqual(change.diffOmitted, 'too-large');

      let all = await history('readHistory', '/diffs/');
      assert.true(all.diffsTruncated, 'the budget ran out');
      let omitted = all.revisions.flatMap(
        (revision: { changes: { diffOmitted?: string }[] }) =>
          revision.changes.map((c) => c.diffOmitted),
      );
      assert.true(
        omitted.includes('budget'),
        `some diffs left for budget: ${omitted}`,
      );
      assert.true(omitted.includes(undefined), 'the diffs that fit are kept');
    });
  });

  module('without a history reader', function (hooks) {
    const realmURL = testRealmURLFor('no-history/');
    const writer = '@writer:localhost';
    let testRealm: Realm;
    let request: RealmRequest;

    setupPermissionedRealmCached(hooks, {
      realmURL,
      permissions: { [writer]: ['read', 'write'] },
      fileSystem: { 'a.txt': 'hello\n' },
      history: { journal: new PostgresChangeJournal() },
      onRealmSetup(args: { testRealm: Realm; request: SuperTest<Test> }) {
        testRealm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
      },
    });

    test('a realm that records no history answers history-unavailable', async function (assert) {
      for (let [name, data] of [
        ['readHistory', {}],
        ['readAtRevision', { revision: 'HEAD' }],
      ] as const) {
        let response = await request
          .post('/_operations')
          .set('Accept', OPERATIONS)
          .set('Content-Type', OPERATIONS)
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, writer, ['read', 'write'])}`,
          )
          .send(
            JSON.stringify({
              'boxel:operations': [
                { op: 'invoke', 'boxel:name': name, href: '/a.txt', data },
              ],
            }),
          );
        assert.strictEqual(response.status, 200, name);
        assert.strictEqual(
          response.body['atomic:results'][0].kind,
          'history-unavailable',
          name,
        );
      }
    });
  });
});
