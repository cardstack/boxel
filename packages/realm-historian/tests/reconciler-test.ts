import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  computeContentHash,
  param,
  SYSTEM_AUTHOR,
  type ChangeStatus,
} from '@cardstack/runtime-common';
import { Recorder } from '../src/recorder.ts';
import { Semaphore } from '../src/semaphore.ts';
import { reconcileKind } from '../src/reconciler.ts';
import { expireJournal } from '../src/journal-retention.ts';
import { LeaseLostError } from '../src/lease.ts';
import { DEFAULT_GROUPING_LIMITS } from '../src/grouper.ts';
import type { RecordedRealm } from '../src/realms.ts';
import {
  MAIN_REF,
  readRevisions,
  repoPath,
  runGit,
  type RevisionRecord,
} from '../src/repo-format.ts';
import {
  appendEvent,
  appendEventOn,
  insertRealm,
  setupTestDatabase,
  type TestRealm,
} from './helpers.ts';
import { fsck } from './git-objects-test.ts';
import {
  setRealmHistorySink,
  type RealmHistoryRecord,
  type RevisionRecord as RevisionTelemetry,
} from '../src/telemetry.ts';

const HOLDER = 'reconciler-test-task';
const BOB = '@bob:localhost';
const T0 = Date.parse('2026-11-11T10:00:00.000Z');

module('reconciler', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let realmDir: string;
  let historyRoot: string;
  let realm: TestRealm;
  let gitDir: string;
  let recorders: Recorder[];
  let fatals: Error[];

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-reconciler-'));
    realmDir = join(root, 'realm');
    historyRoot = join(root, 'history');
    await mkdir(realmDir, { recursive: true });
    realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/realm/',
    });
    gitDir = repoPath(historyRoot, realm.id);
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', $1, now() + interval '1 hour')`,
      { bind: [HOLDER] },
    );
    recorders = [];
    fatals = [];
  });

  hooks.afterEach(async (assert) => {
    for (let recorder of recorders.splice(0)) {
      await recorder.stop();
    }
    assert.deepEqual(fatals, [], 'nothing ended the task');
    for (let repo of await readdir(historyRoot).catch(() => [] as string[])) {
      assert.strictEqual(
        await fsck(join(historyRoot, repo)),
        '',
        `${repo} passes git fsck --strict`,
      );
    }
    await rm(root, { recursive: true, force: true });
  });

  function recorder(): Recorder {
    let created = new Recorder({
      db: database.db,
      realm: { id: realm.id, url: realm.url, directory: realmDir, shard: 0 },
      historyRoot,
      holder: HOLDER,
      io: new Semaphore(4),
      onFatal: (error) => fatals.push(error),
    });
    recorders.push(created);
    return created;
  }

  function recordedRealm(): RecordedRealm {
    return {
      id: realm.id,
      url: realm.url,
      kind: 'source',
      shard: 0,
      directory: realmDir,
      cursor: { xid: '0', seq: 0 },
      head: undefined,
    };
  }

  // Writes the file to disk, as a write does before its transaction.
  async function put(path: string, content: string) {
    let full = join(realmDir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    return {
      path,
      contentHash: computeContentHash(Buffer.from(content)),
      size: Buffer.byteLength(content),
    };
  }

  // The file-meta row a write leaves, or its removal.
  async function setMeta(
    path: string,
    content: string | null,
    db = database.db,
  ): Promise<void> {
    if (content === null) {
      await db.execute(
        `DELETE FROM realm_file_meta WHERE realm_url = $1 AND file_path = $2`,
        { bind: [realm.url, path] },
      );
      return;
    }
    await db.execute(
      `INSERT INTO realm_file_meta
         (realm_url, file_path, created_at, content_hash, content_size)
       VALUES ($1, $2, 0, $3, $4)
       ON CONFLICT (realm_url, file_path) DO UPDATE
         SET content_hash = EXCLUDED.content_hash,
             content_size = EXCLUDED.content_size`,
      {
        bind: [
          realm.url,
          path,
          computeContentHash(Buffer.from(content)),
          Buffer.byteLength(content),
        ],
      },
    );
  }

  // A write through the realm: the file, its file meta, and its event.
  async function write(
    target: Recorder,
    path: string,
    content: string,
    status: ChangeStatus = 'M',
  ): Promise<void> {
    let change = await put(path, content);
    await setMeta(path, content);
    let event = await appendEvent(database.db, realm, {
      author: BOB,
      changes: [{ ...change, status }],
      occurredAt: new Date(T0),
    });
    await target.record(event);
    target.tick(T0 + DEFAULT_GROUPING_LIMITS.maxAgeMs);
    await target.settled();
  }

  // A realm with two recorded files.
  async function recordStart(target: Recorder): Promise<void> {
    await write(target, 'a.json', '{"a":1}', 'A');
    await write(target, 'b.json', '{"b":1}', 'A');
  }

  async function reconcile(
    target: Recorder,
    kind = reconcileKind({ db: database.db }),
  ) {
    return target.runBackground({
      kind: 'reconcile',
      run: async (context) => {
        await kind.run(recordedRealm(), context);
      },
    });
  }

  // Newest first.
  async function history(): Promise<RevisionRecord[]> {
    return readRevisions(gitDir, [MAIN_REF]);
  }

  async function authorOf(revision: string): Promise<string> {
    return (await runGit(gitDir, ['log', '-1', '--format=%an', revision]))
      .toString()
      .trim();
  }

  async function show(revision: string, path: string): Promise<string> {
    return (await runGit(gitDir, ['show', `${revision}:${path}`])).toString();
  }

  async function pathState(): Promise<Record<string, string>> {
    let rows = await database.db.execute(
      `SELECT path, content_hash FROM realm_history_path_state
       WHERE realm_id = $1 ORDER BY path`,
      { bind: [realm.id] },
    );
    return Object.fromEntries(
      rows.map((row) => [row.path as string, row.content_hash as string]),
    );
  }

  async function gapPending(): Promise<boolean> {
    let [row] = await database.db.execute(
      `SELECT gap_pending FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    return Boolean(row.gap_pending);
  }

  async function setEnabled(enabled: boolean): Promise<void> {
    await database.db.execute(
      `UPDATE realm_history_state SET enabled = $2 WHERE realm_id = $1`,
      { bind: [realm.id, enabled] },
    );
  }

  test('a write whose journal row was lost is recorded unattributed', async function (assert) {
    let target = recorder();
    await recordStart(target);
    let [before] = await history();

    // Two writes whose events never made it into the journal.
    await put('a.json', '{"a":2}');
    await setMeta('a.json', '{"a":2}');
    await unlink(join(realmDir, 'b.json'));
    await setMeta('b.json', null);
    await put('c.json', '{"c":1}');
    await setMeta('c.json', '{"c":1}');

    assert.strictEqual(await reconcile(target), 'ran');
    let [revision, previous] = await history();
    assert.strictEqual(previous.id, before.id, 'one revision was added');
    assert.strictEqual(revision.message.split('\n')[0], 'Unattributed changes');
    assert.strictEqual(await authorOf(revision.id), SYSTEM_AUTHOR);
    assert.deepEqual(revision.trailers.channel, ['system']);
    assert.strictEqual(revision.trailers.gap, undefined, 'not a gap');
    assert.deepEqual(revision.changedPaths.sort(), [
      'a.json',
      'b.json',
      'c.json',
    ]);
    assert.strictEqual(await show(revision.id, 'a.json'), '{"a":2}');
    assert.strictEqual(await show(revision.id, 'c.json'), '{"c":1}');
    assert.deepEqual(await pathState(), {
      'a.json': computeContentHash(Buffer.from('{"a":2}')),
      'c.json': computeContentHash(Buffer.from('{"c":1}')),
    });

    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual(
      (await history())[0].id,
      revision.id,
      'a second pass records nothing',
    );
  });

  test('a write whose event is committed but not yet recorded is left to its event', async function (assert) {
    let target = recorder();
    await recordStart(target);
    let [before] = await history();

    let change = await put('a.json', '{"a":2}');
    await setMeta('a.json', '{"a":2}');
    let event = await appendEvent(database.db, realm, {
      author: BOB,
      changes: [{ ...change, status: 'M' }],
      occurredAt: new Date(T0 + 60_000),
    });

    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual((await history())[0].id, before.id, 'nothing recorded');

    await target.record(event);
    target.tick(T0 + 60_000 + DEFAULT_GROUPING_LIMITS.maxAgeMs);
    await target.settled();
    let [revision] = await history();
    assert.strictEqual(
      await authorOf(revision.id),
      BOB,
      "the write's event records it",
    );
  });

  test('a lost write whose path a write still in its transaction has changed on disk is left alone', async function (assert) {
    let target = recorder();
    await recordStart(target);
    let [before] = await history();

    // A write whose journal row was lost: its file meta and the disk agree.
    await put('a.json', '{"a":2}');
    await setMeta('a.json', '{"a":2}');
    // A newer write has its bytes on disk, and its transaction is open.
    let change = await put('a.json', '{"a":3}');
    let other = database.another();
    await other.withTransaction(async (query) => {
      await query([
        `UPDATE realm_file_meta SET content_hash =`,
        param(change.contentHash),
        `, content_size =`,
        param(change.size),
        `WHERE realm_url =`,
        param(realm.url),
        `AND file_path = 'a.json'`,
      ]);
      await appendEventOn(query, realm, {
        author: BOB,
        changes: [{ ...change, status: 'M' }],
        occurredAt: new Date(T0 + 60_000),
      });
      assert.strictEqual(await reconcile(target), 'ran');
    });
    assert.strictEqual(
      (await history())[0].id,
      before.id,
      'the disk agrees with neither the file meta nor the path state',
    );

    // Once it commits, its event records it.
    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual((await history())[0].id, before.id, 'nothing recorded');
  });

  test('a mismatch checked and left to the sweep is read again only once a hash changes, or for a gap', async function (assert) {
    let kind = reconcileKind({ db: database.db });
    let target = recorder();
    await recordStart(target);
    let [before] = await history();

    // File meta and the disk disagree: left to the sweep.
    await setMeta('a.json', '{"a":2}');
    await put('a.json', '{"a":"edited on disk"}');
    await setMeta('b.json', '{"b":2}');
    await put('b.json', '{"b":"edited on disk"}');
    assert.strictEqual(await reconcile(target, kind), 'ran');
    assert.strictEqual((await history())[0].id, before.id);

    // The disk comes to agree with the file meta, with neither hash it
    // compared changing: the pass doesn't read the files again.
    await put('a.json', '{"a":2}');
    await put('b.json', '{"b":2}');
    assert.strictEqual(await reconcile(target, kind), 'ran');
    assert.strictEqual(
      (await history())[0].id,
      before.id,
      'remembered mismatches are not read',
    );

    // b.json's file meta changes, so it is read again.
    await setMeta('b.json', '{"b":3}');
    await put('b.json', '{"b":3}');
    assert.strictEqual(await reconcile(target, kind), 'ran');
    let [revision] = await history();
    assert.deepEqual(revision.changedPaths, ['b.json']);

    // A gap pass reads every mismatch.
    await setEnabled(false);
    await setEnabled(true);
    assert.strictEqual(await reconcile(target, kind), 'ran');
    let [gap] = await history();
    assert.deepEqual(gap.trailers.gap, ['true']);
    assert.deepEqual(gap.changedPaths, ['a.json']);
  });

  test('a pass under which another writer moves HEAD records nothing, and the next records the lost write', async function (assert) {
    let kind = reconcileKind({ db: database.db });
    let target = recorder();
    await recordStart(target);
    await put('a.json', '{"a":2}');
    await setMeta('a.json', '{"a":2}');

    // Another task commits a revision of the same tree.
    let [head] = await history();
    let commit = (
      await runGit(gitDir, [
        '-c',
        'user.name=other',
        '-c',
        'user.email=other@localhost',
        'commit-tree',
        `${head.id}^{tree}`,
        '-p',
        head.id,
        '-m',
        'Another task',
      ])
    )
      .toString()
      .trim();
    await runGit(gitDir, ['update-ref', MAIN_REF, commit]);

    let results: unknown[] = [];
    await target.runBackground({
      kind: 'reconcile',
      run: async (context) => {
        results.push(await kind.run(recordedRealm(), context));
      },
    });
    assert.deepEqual(results, [{ againAfterMs: 1000 }], 'tried again soon');
    assert.strictEqual((await history())[0].id, commit, 'nothing recorded');

    assert.strictEqual(await reconcile(target, kind), 'ran');
    let [revision, previous] = await history();
    assert.strictEqual(previous.id, commit);
    assert.deepEqual(revision.changedPaths, ['a.json']);
    assert.strictEqual(await show(revision.id, 'a.json'), '{"a":2}');
  });

  test("a realm's gap is recorded before the first revision after its recording was turned back on", async function (assert) {
    let target = recorder();
    await recordStart(target);
    await setEnabled(false);
    await put('a.json', '{"a":"while off"}');
    await setMeta('a.json', '{"a":"while off"}');
    await setEnabled(true);

    await write(target, 'b.json', '{"b":2}');
    let [revision, gap] = await history();
    assert.deepEqual(gap.trailers.gap, ['true'], 'the gap comes first');
    assert.deepEqual(gap.changedPaths, ['a.json']);
    assert.strictEqual(await authorOf(revision.id), BOB);
    assert.deepEqual(revision.changedPaths, ['b.json']);
    assert.strictEqual(
      await show(revision.id, 'a.json'),
      '{"a":"while off"}',
      "the write's revision is built on the gap",
    );
    assert.false(await gapPending());
  });

  test("a sweep or scan that records a gap's changes marks its revision as a gap, and leaves the flag to the gap pass", async function (assert) {
    let target = recorder();
    await recordStart(target);
    let commitPending = async () => {
      target.tick(Date.now() + 2 * DEFAULT_GROUPING_LIMITS.maxAgeMs);
      await target.settled();
    };

    await setEnabled(false);
    await put('a.json', '{"a":"while off"}');
    await setMeta('a.json', '{"a":"while off"}');
    await setEnabled(true);
    assert.strictEqual(
      await target.runBackground({
        kind: 'sweep',
        outsideQueue: true,
        run: (context) => context.sweep(),
      }),
      'ran',
    );
    await commitPending();
    let [swept] = await history();
    assert.deepEqual(swept.changedPaths, ['a.json']);
    assert.deepEqual(swept.trailers.gap, ['true'], 'the sweep marks the gap');
    assert.true(await gapPending(), 'and leaves the flag');
    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual((await history())[0].id, swept.id, 'nothing left');
    assert.false(await gapPending(), 'the gap pass clears the flag');

    await setEnabled(false);
    await put('b.json', '{"b":"while off"}');
    await setMeta('b.json', '{"b":"while off"}');
    await setEnabled(true);
    await target.record(
      await appendEvent(database.db, realm, {
        channel: 'system',
        intent: { kind: 'scan' },
        changes: [],
      }),
    );
    await commitPending();
    let [scanned] = await history();
    assert.deepEqual(scanned.changedPaths, ['b.json']);
    assert.deepEqual(scanned.trailers.gap, ['true'], 'the scan marks the gap');
  });

  test('file meta an out-of-band edit left stale, and meta with no hash, are the sweep’s', async function (assert) {
    let target = recorder();
    await recordStart(target);
    let [before] = await history();

    // An edit on disk that bypassed the realm: the file meta still agrees
    // with the path state.
    await put('a.json', '{"a":"edited on disk"}');
    // File meta that disagrees with the path state, while the disk agrees
    // with neither: a lost write, then an out-of-band edit.
    await setMeta('b.json', '{"b":2}');
    await put('b.json', '{"b":"edited on disk"}');
    // A row the indexer wrote for a file it found on disk.
    await put('d.json', '{"d":1}');
    await database.db.execute(
      `INSERT INTO realm_file_meta (realm_url, file_path, created_at)
       VALUES ($1, 'd.json', 0)`,
      { bind: [realm.url] },
    );
    // File meta for a file that isn't on disk.
    await setMeta('e.json', '{"e":1}');

    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual((await history())[0].id, before.id, 'nothing recorded');
  });

  test('a realm whose recording was off records the difference as a gap', async function (assert) {
    let target = recorder();
    await recordStart(target);
    assert.false(await gapPending(), 'no gap while recording');

    await setEnabled(false);
    // A write while recording was off has no event.
    await put('a.json', '{"a":"while off"}');
    await setMeta('a.json', '{"a":"while off"}');
    assert.false(await gapPending(), 'turning recording off marks no gap');
    await setEnabled(true);
    assert.true(await gapPending(), 'turning it back on marks the gap');

    let records: RealmHistoryRecord[] = [];
    setRealmHistorySink((record) => records.push(record));
    try {
      assert.strictEqual(await reconcile(target), 'ran');
    } finally {
      setRealmHistorySink(undefined);
    }
    let [revision] = await history();
    assert.strictEqual(revision.message.split('\n')[0], 'Unattributed changes');
    assert.deepEqual(revision.trailers.gap, ['true']);
    assert.deepEqual(revision.changedPaths, ['a.json']);
    let recorded = records.find(
      (record): record is RevisionTelemetry => record.kind === 'revision',
    );
    assert.deepEqual(
      {
        revision: recorded?.revision,
        subject: recorded?.subject,
        paths: recorded?.paths,
        events: recorded?.events,
      },
      { revision: revision.id, subject: 'gap', paths: 1, events: 0 },
      'the gap revision is recorded as one',
    );
    assert.deepEqual(
      records
        .filter((record) => record.kind === 'reconcile')
        .map(({ mismatches, read, recorded, gap, outcome }) => ({
          mismatches,
          read,
          recorded,
          gap,
          outcome,
        })),
      [
        {
          mismatches: 1,
          read: 1,
          recorded: 1,
          gap: true,
          outcome: 'recorded',
        },
      ],
      'the pass is recorded',
    );
    assert.false(await gapPending(), 'the gap revision clears the flag');
  });

  test('a gap with nothing different clears the flag and records nothing', async function (assert) {
    let target = recorder();
    await recordStart(target);
    let [before] = await history();
    await setEnabled(false);
    await setEnabled(true);
    assert.true(await gapPending());

    assert.strictEqual(await reconcile(target), 'ran');
    assert.strictEqual((await history())[0].id, before.id, 'nothing recorded');
    assert.false(await gapPending(), 'the flag is cleared');
  });

  test('turning recording on for a realm with no HEAD marks no gap', async function (assert) {
    await setEnabled(false);
    await setEnabled(true);
    assert.false(await gapPending());
  });

  test('a realm whose events retention deleted before recording gets a gap revision', async function (assert) {
    let target = recorder();
    await recordStart(target);
    await target.stop();

    await setEnabled(false);
    // A write whose event was still unrecorded when recording was turned
    // off, and expired from the journal while it stayed off.
    let change = await put('a.json', '{"a":"expired"}');
    await setMeta('a.json', '{"a":"expired"}');
    await appendEvent(database.db, realm, {
      author: BOB,
      changes: [{ ...change, status: 'M' }],
      occurredAt: new Date(Date.now() - 8 * 24 * 60 * 60_000),
    });
    // The realm's two recorded events, from T0, have expired too.
    assert.strictEqual(
      await expireJournal({ db: database.db, holder: HOLDER }),
      3,
      "the recorded events and the disabled realm's expired backlog are deleted",
    );
    await setEnabled(true);

    let next = recorder();
    assert.strictEqual(await reconcile(next), 'ran');
    let [revision] = await history();
    assert.deepEqual(revision.trailers.gap, ['true']);
    assert.strictEqual(await show(revision.id, 'a.json'), '{"a":"expired"}');
  });
});

module('journal retention', (hooks) => {
  let database = setupTestDatabase(hooks);
  const OLD = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  const HOLDER = 'retention-test-task';

  hooks.beforeEach(async () => {
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', $1, now() + interval '1 hour')`,
      { bind: [HOLDER] },
    );
  });

  async function event(
    target: TestRealm,
    path: string,
    occurredAt: Date,
    intent?: { kind: 'delete-realm' },
  ) {
    return appendEvent(database.db, target, {
      changes: intent ? [] : [{ path, status: 'M' }],
      occurredAt,
      intent,
    });
  }

  async function remaining(): Promise<{ events: string[]; paths: string[] }> {
    let events = await database.db.execute(
      `SELECT seq::text AS seq FROM realm_change_events
       ORDER BY realm_change_events.seq`,
    );
    let paths = await database.db.execute(
      `SELECT seq::text AS seq FROM (
         SELECT DISTINCT seq FROM realm_change_event_paths
       ) distinct_paths ORDER BY distinct_paths.seq`,
    );
    return {
      events: events.map((row) => row.seq as string),
      paths: paths.map((row) => row.seq as string),
    };
  }

  test('deletes recorded and unrecordable events past retention, in batches, and keeps the rest', async function (assert) {
    let recorded = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/recorded/',
      diskId: 'recorded',
    });
    let disabled = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/disabled/',
      diskId: 'disabled',
      enabled: false,
    });
    let stalled = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/stalled/',
      diskId: 'stalled',
    });
    let published = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/published/',
      diskId: 'published',
      kind: 'published',
    });
    let unregistered = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/gone/',
      diskId: 'gone',
      stateRow: false,
    });

    let expired: string[] = [];
    let kept: string[] = [];
    // Recorded and old: deleted.
    for (let i = 0; i < 3; i++) {
      expired.push(String((await event(recorded, `r${i}.json`, OLD)).seq));
    }
    expired.push(String((await event(recorded, 'r3.json', OLD)).seq));
    // Old and unrecorded on an enabled realm: kept.
    let behind = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/behind/',
      diskId: 'behind',
    });
    kept.push(String((await event(behind, 'pending.json', OLD)).seq));
    // A stalled realm's unrecorded events: kept.
    await database.db.execute(
      `UPDATE realm_history_state SET status = 'stalled' WHERE realm_id = $1`,
      { bind: [stalled.id] },
    );
    kept.push(String((await event(stalled, 's.json', OLD)).seq));
    // Realms that don't record: deleted.
    expired.push(String((await event(disabled, 'd.json', OLD)).seq));
    expired.push(String((await event(published, 'p.json', OLD)).seq));
    expired.push(String((await event(unregistered, 'u.json', OLD)).seq));
    // A deleted realm's history still to remove: its delete-realm event is
    // kept while the realm has a state row.
    await database.db.execute(`DELETE FROM realm_registry WHERE id = $1`, {
      bind: [disabled.id],
    });
    kept.push(
      String((await event(disabled, '', OLD, { kind: 'delete-realm' })).seq),
    );
    // Recorded but young: kept.
    let young = await event(recorded, 'young.json', new Date());
    kept.push(String(young.seq));
    await database.db.execute(
      `UPDATE realm_history_state SET cursor_xid = $2::xid8, cursor_seq = $3
       WHERE realm_id = $1`,
      { bind: [recorded.id, young.xid, young.seq] },
    );
    // Expired but above the first unexpired event, which bounds the run:
    // kept until a later run.
    let late = String((await event(published, 'late.json', OLD)).seq);
    kept.push(late);

    let records: RealmHistoryRecord[] = [];
    setRealmHistorySink((record) => records.push(record));
    let deleted: number;
    try {
      deleted = await expireJournal({
        db: database.db,
        holder: HOLDER,
        batchSize: 2,
      });
    } finally {
      setRealmHistorySink(undefined);
    }
    assert.strictEqual(deleted, expired.length);
    assert.deepEqual(
      records.map((record) =>
        record.kind === 'retention'
          ? { kind: record.kind, deleted: record.deleted }
          : record,
      ),
      [{ kind: 'retention', deleted: expired.length }],
      'the run is recorded',
    );
    let left = await remaining();
    assert.deepEqual(
      left.events,
      [...kept].sort((a, b) => Number(a) - Number(b)),
    );
    let deleteRealm = kept[kept.length - 3];
    assert.deepEqual(
      left.paths,
      kept
        .filter((seq) => seq !== deleteRealm)
        .sort((a, b) => Number(a) - Number(b)),
      'the path rows of the deleted events go with them',
    );
  });

  test('the cursor compares events by transaction before seq, so an event with a lower seq in a later transaction is kept', async function (assert) {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/recorded/',
    });
    // `early` takes its transaction id first and its seq last; `late`
    // commits in a later transaction with a lower seq.
    let other = database.another();
    let early!: { xid: string; seq: number };
    let late!: { xid: string; seq: number };
    await other.withTransaction(async (query) => {
      await query([`SELECT pg_current_xact_id()`]);
      late = await appendEvent(database.db, realm, {
        changes: [{ path: 'late.json', status: 'M' }],
        occurredAt: OLD,
      });
      early = await appendEventOn(query, realm, {
        changes: [{ path: 'early.json', status: 'M' }],
        occurredAt: OLD,
      });
    });
    assert.true(
      late.seq < early.seq,
      'the later transaction has the lower seq',
    );
    // Recorded through `early`, not `late`.
    await database.db.execute(
      `UPDATE realm_history_state SET cursor_xid = $2::xid8, cursor_seq = $3
       WHERE realm_id = $1`,
      { bind: [realm.id, early.xid, early.seq] },
    );

    assert.strictEqual(
      await expireJournal({ db: database.db, holder: HOLDER }),
      1,
    );
    assert.deepEqual((await remaining()).events, [String(late.seq)]);
  });

  test('a task that does not hold shard 0 deletes nothing', async function (assert) {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/recorded/',
      enabled: false,
    });
    await event(realm, 'a.json', OLD);
    await assert.rejects(
      expireJournal({ db: database.db, holder: 'someone-else' }),
      LeaseLostError,
    );
    assert.strictEqual((await remaining()).events.length, 1);
  });
});
