import QUnit from 'qunit';
const { module, test } = QUnit;
import { spawn } from 'node:child_process';
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  computeContentHash,
  type ChangeEvent,
  type ChangeEventChange,
  type ChangeStatus,
} from '@cardstack/runtime-common';
import { beginObjectRemoval } from '../src/git-objects.ts';
import {
  Recorder,
  RecorderFatalError,
  type BackgroundContext,
  type BackgroundOutcome,
  type RecorderStep,
} from '../src/recorder.ts';
import { Semaphore } from '../src/semaphore.ts';
import { STALE_READ_ATTEMPTS } from '../src/sweeper.ts';
import { needsBackfill } from '../src/backfill.ts';
import { LeaseLostError } from '../src/lease.ts';
import { expireJournal } from '../src/journal-retention.ts';
import { DEFAULT_GROUPING_LIMITS } from '../src/grouper.ts';
import { sweepKind } from '../src/sweeper.ts';
import type { RecordedRealm } from '../src/realms.ts';
import { Historian } from '../src/historian.ts';
import { Heartbeat } from '../src/health.ts';
import {
  MAIN_REF,
  parseIncludesSuperseded,
  parseJournalSeq,
  parseSizeOnlyMarker,
  readMain,
  readRevisions,
  repoPath,
  runGit,
  SIZE_ONLY_MARKER_NAME,
  type RevisionRecord,
} from '../src/repo-format.ts';
import {
  appendEvent,
  appendEventOn,
  cachedAsMissing,
  insertRealm,
  setCursor,
  setupTestDatabase,
  sleep,
  staleReadsAt,
  waitUntil,
  type EventFields,
  type TestRealm,
} from './helpers.ts';
import { fsck, git } from './git-objects-test.ts';
import {
  setRealmHistorySink,
  type RealmHistoryRecord,
  type RevisionRecord as RevisionTelemetry,
} from '../src/telemetry.ts';

const HOLDER = 'recorder-test-task';
const RESTORE = join(import.meta.dirname, '..', 'scripts', 'restore.ts');
const ALICE = '@alice:localhost';
const BOB = '@bob:localhost';
const AGENT = 'anthropic/claude-sonnet';
const ROOM = '!room:localhost';
const PATH = 'Author/jane.json';
const T0 = Date.parse('2026-11-11T10:00:00.000Z');
const { quietPeriodMs, maxAgeMs } = DEFAULT_GROUPING_LIMITS;

function at(offsetMs: number): Date {
  return new Date(T0 + offsetMs);
}

module('recorder', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let realmDir: string;
  let historyRoot: string;
  let realm: TestRealm;
  let gitDir: string;
  let fatals: Error[];
  let recorders: Recorder[];
  let records: RealmHistoryRecord[];

  // The `revision` records written, oldest first, without their timings.
  function revisionRecords() {
    return records
      .filter(
        (record): record is RevisionTelemetry => record.kind === 'revision',
      )
      .map((record) => {
        let fields: Partial<RevisionTelemetry> = { ...record };
        delete fields.commitMs;
        delete fields.lagMs;
        delete fields.captureMsMax;
        delete fields.closedBy;
        return fields;
      });
  }

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-recorder-'));
    realmDir = join(root, 'realm');
    historyRoot = join(root, 'history');
    await mkdir(realmDir, { recursive: true });
    realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/realm/',
    });
    gitDir = repoPath(historyRoot, realm.id);
    await holdLease(HOLDER);
    fatals = [];
    recorders = [];
    records = [];
    setRealmHistorySink((record) => records.push(record));
  });

  hooks.afterEach(async (assert) => {
    for (let recorder of recorders.splice(0)) {
      await recorder.stop();
    }
    setRealmHistorySink(undefined);
    for (let repo of await readdir(historyRoot).catch(() => [] as string[])) {
      assert.strictEqual(
        await fsck(join(historyRoot, repo)),
        '',
        `${repo} passes git fsck --strict`,
      );
      assert.deepEqual(
        (await objectFiles(join(historyRoot, repo))).temporary,
        [],
        `a stopped recorder leaves no unfinished pack in ${repo}`,
      );
    }
    await rm(root, { recursive: true, force: true });
  });

  // How many loose objects and packs the repo holds, and the temporary
  // files of packs not yet finished.
  async function objectFiles(repo = gitDir) {
    let objects = join(repo, 'objects');
    let loose = 0;
    for (let name of await readdir(objects)) {
      if (/^[0-9a-f]{2}$/.test(name)) {
        loose += (await readdir(join(objects, name))).length;
      }
    }
    let pack = await readdir(join(objects, 'pack'));
    return {
      loose,
      packs: pack.filter((name) => name.endsWith('.pack')).length,
      temporary: pack.filter((name) => name.startsWith('tmp_')),
    };
  }

  async function holdLease(holder: string): Promise<void> {
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', $1, now() + interval '1 hour')
       ON CONFLICT (shard) DO UPDATE
         SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at`,
      { bind: [holder] },
    );
  }

  async function expireLease(): Promise<void> {
    await database.db.execute(
      `UPDATE realm_historian_leases SET expires_at = now() - interval '1 second'
       WHERE shard = '0'`,
    );
  }

  function recorder(
    options: {
      holder?: string;
      onFatal?: (error: Error) => void;
      sizeOnlyThresholdBytes?: number;
      maxQueuedEvents?: number;
      before?: (step: RecorderStep) => Promise<void>;
      io?: Semaphore;
      walks?: Semaphore;
      onCommits?: (count: number) => void;
    } = {},
  ): Recorder {
    let created = new Recorder({
      db: database.db,
      realm: { id: realm.id, url: realm.url, directory: realmDir, shard: 0 },
      historyRoot,
      holder: options.holder ?? HOLDER,
      io: options.io ?? new Semaphore(4),
      walks: options.walks,
      onFatal: options.onFatal ?? ((error) => fatals.push(error)),
      onCommits: options.onCommits,
      sizeOnlyThresholdBytes: options.sizeOnlyThresholdBytes,
      maxQueuedEvents: options.maxQueuedEvents,
      testHooks: options.before ? { before: options.before } : undefined,
    });
    recorders.push(created);
    return created;
  }

  // Writes the file into the realm and describes the change as the realm
  // server's journal does.
  async function put(
    path: string,
    content: string | Uint8Array,
    status: ChangeStatus = 'M',
  ): Promise<ChangeEventChange> {
    let full = join(realmDir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    let bytes = typeof content === 'string' ? Buffer.from(content) : content;
    return {
      path,
      status,
      contentHash: computeContentHash(bytes),
      size: bytes.byteLength,
    };
  }

  async function grow(
    path: string,
    content: string,
    status: ChangeStatus = 'M',
  ): Promise<ChangeEventChange> {
    let full = join(realmDir, path);
    await mkdir(dirname(full), { recursive: true });
    await appendFile(full, content);
    let bytes = await readRealm(path);
    return {
      path,
      status,
      contentHash: computeContentHash(bytes),
      size: bytes.byteLength,
      appended: true,
    };
  }

  async function readRealm(path: string): Promise<Buffer> {
    let { readFile } = await import('node:fs/promises');
    return readFile(join(realmDir, path));
  }

  function event(fields: EventFields): Promise<ChangeEvent> {
    return appendEvent(database.db, realm, fields);
  }

  // An AI tool call's write of `content` to `PATH`, `offsetMs` after T0.
  async function aiPatch(
    toolCall: string,
    content: string,
    offsetMs: number,
  ): Promise<ChangeEvent> {
    return event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: toolCall,
      changes: [await put(PATH, content)],
      occurredAt: at(offsetMs),
    });
  }

  async function feed(
    target: Recorder,
    events: ChangeEvent[],
    tickAt?: number,
  ): Promise<void> {
    for (let next of events) {
      await target.record(next);
    }
    if (tickAt !== undefined) {
      target.tick(tickAt);
    }
    await target.settled();
  }

  // A first revision of `PATH` by Bob, a minute before T0, so the writes
  // the tests make are updates.
  async function recordInitial(target: Recorder): Promise<ChangeEvent> {
    let initial = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"initial"}', 'A')],
      occurredAt: at(-60_000),
    });
    await feed(target, [initial], T0 - 60_000 + quietPeriodMs);
    return initial;
  }

  // Oldest first.
  async function history(): Promise<RevisionRecord[]> {
    return (await readRevisions(gitDir, [MAIN_REF])).reverse();
  }

  function subjectOf(revision: RevisionRecord): string {
    return revision.message.split('\n')[0];
  }

  async function show(revision: string, path: string): Promise<string> {
    return (await runGit(gitDir, ['show', `${revision}:${path}`])).toString();
  }

  async function authorOf(
    revision: string,
  ): Promise<{ name: string; email: string; date: number; committer: string }> {
    let [name, email, date, committer] = (
      await git(
        gitDir,
        'log',
        '-1',
        '--format=%an%x00%ae%x00%at%x00%cn',
        revision,
      )
    )
      .trim()
      .split('\0');
    return { name, email, date: Number(date), committer };
  }

  async function treeOf(revision: string): Promise<string> {
    return (await git(gitDir, 'rev-parse', `${revision}^{tree}`)).trim();
  }

  async function state(): Promise<{ cursorSeq: number; head: string | null }> {
    let [row] = await database.db.execute(
      `SELECT cursor_seq::text AS cursor_seq, head FROM realm_history_state
       WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    return {
      cursorSeq: Number(row.cursor_seq),
      head: (row.head as string | null) ?? null,
    };
  }

  async function cursorOf(): Promise<{ xid: string; seq: number }> {
    let [row] = await database.db.execute(
      `SELECT cursor_xid::text AS xid, cursor_seq::text AS seq
       FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    return { xid: row.xid as string, seq: Number(row.seq) };
  }

  async function statusOf(): Promise<string> {
    let [row] = await database.db.execute(
      `SELECT status FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    return row.status as string;
  }

  // Runs `scripts/restore.ts` for the realm as an operator does.
  async function restore(): Promise<{ code: number | null; log: string }> {
    let child = spawn(
      process.execPath,
      [RESTORE, realm.url, `--historyRoot=${historyRoot}`],
      {
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    let code = await new Promise<number | null>((resolve) =>
      child.once('exit', resolve),
    );
    return { code, log };
  }

  async function pathState(): Promise<
    Record<string, { hash: string; size: number; object: string }>
  > {
    let rows = await database.db.execute(
      `SELECT path, content_hash, size::text AS size, object_id
       FROM realm_history_path_state WHERE realm_id = $1 ORDER BY path`,
      { bind: [realm.id] },
    );
    return Object.fromEntries(
      rows.map((row) => [
        row.path as string,
        {
          hash: row.content_hash as string,
          size: Number(row.size),
          object: row.object_id as string,
        },
      ]),
    );
  }

  // Every event `seq` each revision's `Boxel-Journal-Seq` covers. The tests'
  // events commit in `seq` order, so a range is every `seq` from its first to
  // its last that belongs to the realm.
  async function coveredSeqs(revisions: RevisionRecord[]): Promise<number[][]> {
    let rows = await database.db.execute(
      `SELECT seq FROM realm_change_events WHERE realm_id = $1 ORDER BY seq`,
      { bind: [realm.id] },
    );
    let seqs = rows.map((row) => Number(row.seq));
    return revisions.map((revision) =>
      (revision.trailers.journalSeq ?? []).flatMap((value) => {
        let range = parseJournalSeq(value)!;
        return seqs.filter((seq) => seq >= range.first && seq <= range.last);
      }),
    );
  }

  test('an autosave burst becomes one revision of the last content', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let burst: ChangeEvent[] = [];
    for (let i = 0; i < 8; i++) {
      let saved = await event({
        author: ALICE,
        channel: 'host',
        changes: [await put(PATH, `{"v":${i}}`)],
        occurredAt: at(i * 1000),
      });
      await target.record(saved);
      burst.push(saved);
    }
    target.tick(T0 + 7000 + quietPeriodMs);
    await target.settled();

    let revisions = await history();
    assert.strictEqual(revisions.length, 2, 'the burst is one revision');
    let revision = revisions[1];
    assert.strictEqual(
      subjectOf(revision),
      'Update Author/jane.json (8 writes)',
    );
    assert.deepEqual(revision.trailers.writeCount, ['8']);
    assert.deepEqual(revision.trailers.firstWriteAt, [at(0).toISOString()]);
    assert.deepEqual(revision.trailers.channel, ['host']);
    assert.deepEqual(revision.trailers.journalSeq, [
      `${burst[0].seq}-${burst[7].seq}`,
    ]);
    let author = await authorOf(revision.id);
    assert.strictEqual(author.name, ALICE);
    assert.strictEqual(author.email, ALICE);
    assert.strictEqual(
      author.date,
      (T0 + 7000) / 1000,
      'dated at the last save',
    );
    assert.strictEqual(author.committer, 'realm-historian');
    assert.strictEqual(
      await show(revision.id, PATH),
      '{"v":7}',
      'only the last content',
    );
    assert.deepEqual(await state(), {
      cursorSeq: burst[7].seq,
      head: revision.id,
    });
    let paths = await pathState();
    assert.strictEqual(paths[PATH].hash, computeContentHash('{"v":7}'));
    assert.strictEqual(paths[PATH].size, 7);
    assert.deepEqual(fatals, []);
  });

  test("a user's edit and the AI's patch that follows are two revisions", async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      channel: 'host',
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    await feed(target, [edit]);
    let patch = await event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: 'tool-call-1',
      changes: [await put(PATH, '{"v":"ai"}')],
      occurredAt: at(300),
    });
    await feed(target, [patch], T0 + 300 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 3);
    let [, userRevision, aiRevision] = revisions;
    assert.strictEqual(subjectOf(userRevision), 'Update Author/jane.json');
    assert.deepEqual(userRevision.trailers.channel, ['host']);
    assert.strictEqual(await show(userRevision.id, PATH), '{"v":"alice"}');
    assert.strictEqual(subjectOf(aiRevision), 'Update Author/jane.json');
    assert.deepEqual(aiRevision.trailers.channel, ['ai-assistant']);
    assert.deepEqual(aiRevision.trailers.agent, [AGENT]);
    assert.deepEqual(aiRevision.trailers.room, [ROOM]);
    assert.deepEqual(aiRevision.trailers.correlationIds, ['tool-call-1']);
    assert.strictEqual(
      (await authorOf(aiRevision.id)).name,
      ALICE,
      'the human stays the author',
    );
    assert.strictEqual(await show(aiRevision.id, PATH), '{"v":"ai"}');
    for (let revision of revisions) {
      assert.strictEqual(revision.trailers.superseded, undefined);
      assert.strictEqual(revision.trailers.includesSuperseded, undefined);
    }
  });

  test("a user's edit replaced before capture is recorded as having happened, with its content not kept", async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      channel: 'host',
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let patch = await event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: 'tool-call-1',
      changes: [await put(PATH, '{"v":"ai"}')],
      occurredAt: at(300),
    });
    // Capture is behind: the file already holds the AI's bytes when the
    // user's edit is captured.
    await feed(target, [edit, patch], T0 + 300 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 3);
    let [initial, userRevision, aiRevision] = revisions;
    assert.strictEqual(
      subjectOf(userRevision),
      'Update Author/jane.json (content not kept)',
    );
    assert.strictEqual((await authorOf(userRevision.id)).name, ALICE);
    assert.deepEqual(userRevision.trailers.channel, ['host']);
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(userRevision.trailers.journalSeq, [`${edit.seq}`]);
    assert.strictEqual(
      await treeOf(userRevision.id),
      await treeOf(initial.id),
      "the user's revision is an empty commit",
    );
    assert.deepEqual(aiRevision.trailers.includesSuperseded, [
      `${userRevision.id} ${PATH}`,
    ]);
    assert.deepEqual(
      parseIncludesSuperseded(aiRevision.trailers.includesSuperseded![0]),
      { revision: userRevision.id, path: PATH },
    );
    assert.strictEqual(await show(aiRevision.id, PATH), '{"v":"ai"}');
    assert.deepEqual(aiRevision.trailers.journalSeq, [`${patch.seq}`]);
    assert.deepEqual(await state(), {
      cursorSeq: patch.seq,
      head: aiRevision.id,
    });
  });

  for (let staleReads of [1, STALE_READ_ATTEMPTS]) {
    test(`an edit replaced by another client while it is read is recorded as superseded, after ${staleReads} stale read(s), and recording goes on`, async (assert) => {
      let target = recorder();
      await recordInitial(target);
      let edit = await event({
        author: ALICE,
        channel: 'host',
        changes: [await put(PATH, '{"v":"alice"}')],
        occurredAt: at(0),
      });
      let aiBytes = Buffer.from('{"v":"ai"}');
      let patch = await event({
        author: ALICE,
        channel: 'ai-assistant',
        agent: AGENT,
        room: ROOM,
        correlationId: 'tool-call-1',
        changes: [
          {
            path: PATH,
            status: 'M',
            contentHash: computeContentHash(aiBytes),
            size: aiBytes.byteLength,
          },
        ],
        occurredAt: at(300),
      });
      // Another realm-server task renames the AI's write over the file
      // capture has open, so reading the user's edit fails with ESTALE.
      let full = join(realmDir, PATH);
      let restore = staleReadsAt(full, staleReads, async () => {
        await writeFile(`${full}.renamed`, aiBytes);
        await rename(`${full}.renamed`, full);
      });
      try {
        await feed(target, [edit, patch], T0 + 300 + quietPeriodMs);
      } finally {
        restore();
      }

      assert.deepEqual(fatals, [], 'the realm does not stall');
      let revisions = await history();
      assert.strictEqual(revisions.length, 3);
      let [, userRevision, aiRevision] = revisions;
      assert.strictEqual(
        subjectOf(userRevision),
        'Update Author/jane.json (content not kept)',
      );
      assert.strictEqual((await authorOf(userRevision.id)).name, ALICE);
      assert.deepEqual(userRevision.trailers.superseded, [PATH]);
      assert.strictEqual(await show(aiRevision.id, PATH), '{"v":"ai"}');
      assert.deepEqual(aiRevision.trailers.journalSeq, [`${patch.seq}`]);
      assert.deepEqual(await state(), {
        cursorSeq: patch.seq,
        head: aiRevision.id,
      });
    });
  }

  for (let staleParentOpens of [0, 1]) {
    test(`a recreated path the file system has cached as missing is recorded with its content, under its author, after ${staleParentOpens} stale open(s) of its directory`, async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await rm(join(realmDir, PATH));
      let deletion = await event({
        author: BOB,
        changes: [{ path: PATH, status: 'D' }],
        occurredAt: at(0),
      });
      let recreation = await event({
        author: ALICE,
        channel: 'host',
        changes: [await put(PATH, '{"v":"restored"}', 'A')],
        occurredAt: at(300),
      });
      // The client still trusts the "no such file" it cached when the
      // deletion was captured.
      let restore = cachedAsMissing(join(realmDir, PATH), { staleParentOpens });
      try {
        await feed(target, [deletion, recreation], T0 + 300 + quietPeriodMs);
      } finally {
        restore();
      }

      let revisions = await history();
      assert.strictEqual(revisions.length, 3);
      let [, deletionRevision, recreationRevision] = revisions;
      assert.strictEqual(
        subjectOf(deletionRevision),
        'Delete Author/jane.json',
      );
      assert.strictEqual(subjectOf(recreationRevision), 'Add Author/jane.json');
      assert.strictEqual((await authorOf(recreationRevision.id)).name, ALICE);
      assert.strictEqual(recreationRevision.trailers.superseded, undefined);
      assert.strictEqual(
        await show(recreationRevision.id, PATH),
        '{"v":"restored"}',
      );
    });
  }

  test('an edit replaced during every read with no newer event records the bytes on disk as unattributed once the maximum age passes, even when the path is then cached as missing', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let restore = staleReadsAt(join(realmDir, PATH), STALE_READ_ATTEMPTS);
    try {
      await feed(target, [edit], T0 + quietPeriodMs);
    } finally {
      restore();
    }
    // By the time the group settles, the client has cached the path as
    // missing.
    restore = cachedAsMissing(join(realmDir, PATH));
    try {
      await feed(target, [], T0 + maxAgeMs);
    } finally {
      restore();
    }

    assert.deepEqual(fatals, [], 'the realm does not stall');
    let revisions = await history();
    assert.strictEqual(revisions.length, 3);
    let [, userRevision, unattributed] = revisions;
    assert.strictEqual(
      subjectOf(userRevision),
      'Update Author/jane.json (content not kept)',
    );
    assert.strictEqual(subjectOf(unattributed), 'Unattributed changes');
    assert.strictEqual(
      await show(unattributed.id, PATH),
      '{"v":"alice"}',
      'the file on disk is recorded, not deleted',
    );
  });

  test('an edit replaced during every read, and again when its group settles, is left as recorded rather than deleted', async (assert) => {
    let target = recorder();
    let initial = await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let restore = staleReadsAt(join(realmDir, PATH), 2 * STALE_READ_ATTEMPTS);
    try {
      await feed(target, [edit], T0 + quietPeriodMs);
      await feed(target, [], T0 + maxAgeMs);
    } finally {
      restore();
    }

    assert.deepEqual(fatals, [], 'the realm does not stall');
    let revisions = await history();
    assert.strictEqual(revisions.length, 2, 'no unattributed revision');
    let [initialRevision, userRevision] = revisions;
    assert.strictEqual(
      subjectOf(userRevision),
      'Update Author/jane.json (content not kept)',
    );
    assert.strictEqual(
      await treeOf(userRevision.id),
      await treeOf(initialRevision.id),
      'the path keeps what was recorded',
    );
    assert.strictEqual(
      (await pathState())[PATH].hash,
      initial.changes[0].contentHash,
    );
  });

  test('an append above the size threshold is a size-only entry no later append supersedes', async (assert) => {
    let target = recorder({ sizeOnlyThresholdBytes: 1000 });
    let first = await event({
      author: ALICE,
      changes: [await grow('logs/events.jsonl', 'a'.repeat(1500), 'A')],
      occurredAt: at(0),
    });
    let second = await event({
      author: BOB,
      changes: [await grow('logs/events.jsonl', 'b'.repeat(100))],
      occurredAt: at(500),
    });
    // Both appends have landed before either is captured.
    await feed(target, [first, second], T0 + 500 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 2);
    for (let [index, expected] of [
      [0, first],
      [1, second],
    ] as const) {
      let revision = revisions[index];
      assert.strictEqual(
        revision.trailers.superseded,
        undefined,
        'nothing is superseded',
      );
      let [type] = (
        await git(gitDir, 'cat-file', '-t', `${revision.id}:logs/events.jsonl`)
      ).split('\n');
      assert.strictEqual(type, 'tree', 'the file is a size-only entry');
      let marker = parseSizeOnlyMarker(
        await show(revision.id, `logs/events.jsonl/${SIZE_ONLY_MARKER_NAME}`),
      );
      assert.deepEqual(marker, {
        size: expected.changes[0].size,
        fingerprint: expected.changes[0].contentHash,
      });
    }
    assert.deepEqual(
      revisionRecords(),
      [first, second].map((expected, index) => ({
        kind: 'revision',
        realm: realm.url,
        revision: revisions[index].id,
        subject: 'changes',
        seqFirst: expected.seq,
        seqLast: expected.seq,
        operationIds: [],
        events: 1,
        paths: 1,
        sizeOnly: 1,
        superseded: 0,
        includesSuperseded: 0,
        partial: false,
      })),
      'each revision is recorded with its size-only entry',
    );
    let paths = await pathState();
    assert.strictEqual(paths['logs/events.jsonl'].size, 1600);
    assert.strictEqual(
      paths['logs/events.jsonl'].hash,
      second.changes[0].contentHash,
    );
  });

  test("an append below the size threshold keeps the bytes up to its event's size", async (assert) => {
    let target = recorder();
    let first = await event({
      author: ALICE,
      changes: [await grow('logs/small.jsonl', 'a'.repeat(100), 'A')],
      occurredAt: at(0),
    });
    let second = await event({
      author: BOB,
      changes: [await grow('logs/small.jsonl', 'b'.repeat(50))],
      occurredAt: at(500),
    });
    await feed(target, [first, second], T0 + 500 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 2);
    assert.strictEqual(
      await show(revisions[0].id, 'logs/small.jsonl'),
      'a'.repeat(100),
    );
    assert.strictEqual(
      await show(revisions[1].id, 'logs/small.jsonl'),
      'a'.repeat(100) + 'b'.repeat(50),
    );
    for (let revision of revisions) {
      assert.strictEqual(revision.trailers.superseded, undefined);
    }
  });

  test('a batch that failed partway records the paths that landed, marked partial', async (assert) => {
    let target = recorder();
    let batch = await event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: 'tool-call-7',
      operationId: 'op-7',
      partial: true,
      changes: [
        await put('Author/a.json', '{"a":1}', 'A'),
        await put('Author/b.json', '{"b":1}', 'A'),
      ],
      occurredAt: at(0),
    });
    await feed(target, [batch], T0 + quietPeriodMs);

    let [revision] = await history();
    assert.strictEqual(subjectOf(revision), 'Add 2 files in Author/');
    assert.deepEqual(revision.trailers.partial, ['true']);
    assert.deepEqual(revision.trailers.agent, [AGENT]);
    assert.deepEqual(revisionRecords(), [
      {
        kind: 'revision',
        realm: realm.url,
        revision: revision.id,
        subject: 'changes',
        seqFirst: batch.seq,
        seqLast: batch.seq,
        operationIds: ['op-7'],
        events: 1,
        paths: 2,
        sizeOnly: 0,
        superseded: 0,
        includesSuperseded: 0,
        partial: true,
      },
    ]);
    assert.deepEqual(
      (await git(gitDir, 'ls-tree', '-r', '--name-only', revision.id))
        .trim()
        .split('\n'),
      ['Author/a.json', 'Author/b.json'],
    );
  });

  for (let [step, when] of [
    ['commit', 'before its HEAD check'],
    ['update-ref', 'between its HEAD check and moving HEAD'],
  ] as const) {
    test(`a recorder whose HEAD another writer moves ${when} regroups, so no event is in two revisions`, async (assert) => {
      let first = await event({
        author: ALICE,
        changes: [await put('a.json', '{"a":1}', 'A')],
        occurredAt: at(0),
      });
      let second = await event({
        author: ALICE,
        changes: [await put('b.json', '{"b":1}', 'A')],
        occurredAt: at(1000),
      });
      let third = await event({
        author: BOB,
        changes: [await put('c.json', '{"c":1}', 'A')],
        occurredAt: at(1500),
      });
      // Another task, which has lost the lease, records the first event alone
      // while this recorder commits the first two together. Its commit lands;
      // its cursor update fails on the lease.
      let otherFatals: Error[] = [];
      let interfered = false;
      let target = recorder({
        before: async (reached) => {
          if (reached !== step || interfered) {
            return;
          }
          interfered = true;
          let other = recorder({
            holder: 'a-task-that-lost-the-lease',
            onFatal: (error) => otherFatals.push(error),
          });
          await feed(other, [first], T0 + 10_000);
        },
      });
      await feed(target, [first, second, third], T0 + 1500 + quietPeriodMs);

      assert.true(interfered);
      assert.strictEqual(otherFatals.length, 1);
      assert.true(
        otherFatals[0] instanceof LeaseLostError,
        'the other task loses on the lease',
      );
      assert.deepEqual(fatals, []);
      let revisions = await history();
      let covered = await coveredSeqs(revisions);
      assert.deepEqual(covered, [[first.seq], [second.seq], [third.seq]]);
      let all = covered.flat();
      assert.strictEqual(
        new Set(all).size,
        all.length,
        'no event is in two revisions',
      );
      assert.deepEqual(await state(), {
        cursorSeq: third.seq,
        head: revisions[2].id,
      });
      let paths = await pathState();
      assert.deepEqual(Object.keys(paths), ['a.json', 'b.json', 'c.json']);
      assert.strictEqual(
        paths['a.json'].hash,
        computeContentHash('{"a":1}'),
        "path state includes the other writer's revision",
      );
    });
  }

  for (let [lease, takeLease] of [
    ['another task holds it', () => holdLease('another-task')],
    ['it has expired', () => expireLease()],
  ] as const) {
    test(`the cursor never advances without the lease: ${lease}`, async (assert) => {
      await takeLease();
      let target = recorder();
      let edit = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":1}', 'A')],
        occurredAt: at(0),
      });
      await feed(target, [edit], T0 + quietPeriodMs);

      assert.strictEqual(fatals.length, 1);
      assert.true(fatals[0] instanceof LeaseLostError);
      assert.strictEqual(target.state, 'stopped');
      assert.deepEqual(await state(), { cursorSeq: 0, head: null });
      assert.deepEqual(await pathState(), {});
      assert.notStrictEqual(
        await readMain(gitDir),
        undefined,
        'the commit landed, and the next holder skips past it',
      );
    });
  }

  test('a mismatch with no newer event waits the maximum age, then records the disk content as unattributed', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    // Replaced on disk by something that writes no event.
    await put(PATH, '{"v":"out of band"}');
    await feed(target, [edit], T0 + quietPeriodMs);
    assert.strictEqual((await history()).length, 1, 'the group waits');
    await feed(target, [], T0 + maxAgeMs - 1);
    assert.strictEqual((await history()).length, 1, 'until the maximum age');
    await feed(target, [], T0 + maxAgeMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 3);
    let [, userRevision, unattributed] = revisions;
    assert.strictEqual(
      subjectOf(userRevision),
      'Update Author/jane.json (content not kept)',
    );
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.strictEqual(subjectOf(unattributed), 'Unattributed changes');
    assert.strictEqual((await authorOf(unattributed.id)).name, 'boxel-system');
    assert.deepEqual(unattributed.trailers.channel, ['system']);
    assert.deepEqual(unattributed.trailers.includesSuperseded, [
      `${userRevision.id} ${PATH}`,
    ]);
    assert.strictEqual(unattributed.trailers.journalSeq, undefined);
    assert.strictEqual(
      await show(unattributed.id, PATH),
      '{"v":"out of band"}',
    );
    assert.deepEqual(await state(), {
      cursorSeq: edit.seq,
      head: unattributed.id,
    });
    assert.strictEqual(
      (await pathState())[PATH].hash,
      computeContentHash('{"v":"out of band"}'),
    );
  });

  test('an unattributed revision after two supersessions names both, newest first', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let patch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 300);
    // Replaced on disk by something that writes no event.
    await put(PATH, '{"v":"out of band"}');
    await feed(target, [edit, patch], T0 + 300 + quietPeriodMs);
    await feed(target, [], T0 + 300 + maxAgeMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 4);
    let [, userRevision, aiRevision, unattributed] = revisions;
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(aiRevision.trailers.superseded, [PATH]);
    assert.strictEqual(subjectOf(unattributed), 'Unattributed changes');
    assert.deepEqual(unattributed.trailers.includesSuperseded, [
      `${aiRevision.id} ${PATH}`,
      `${userRevision.id} ${PATH}`,
    ]);
    assert.strictEqual(
      await show(unattributed.id, PATH),
      '{"v":"out of band"}',
    );
  });

  test('a mismatch is superseded once a newer event for the path reaches the journal during the wait', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let replacement = await put(PATH, '{"v":"ai"}');
    await feed(target, [edit], T0 + quietPeriodMs);
    assert.strictEqual((await history()).length, 1, 'the group waits');
    // The newer write's event commits, but the recorder hasn't been handed
    // it yet.
    let patch = await event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: 'tool-call-2',
      changes: [replacement],
      occurredAt: at(500),
    });
    await feed(target, [], T0 + quietPeriodMs + 1);
    let revisions = await history();
    assert.strictEqual(revisions.length, 2, "the user's write is superseded");
    assert.deepEqual(revisions[1].trailers.superseded, [PATH]);
    await feed(target, [patch], T0 + 500 + quietPeriodMs);
    revisions = await history();
    assert.strictEqual(revisions.length, 3);
    assert.deepEqual(revisions[2].trailers.includesSuperseded, [
      `${revisions[1].id} ${PATH}`,
    ]);
    assert.deepEqual(
      revisionRecords()
        .slice(1)
        .map(({ revision, superseded, includesSuperseded, events }) => ({
          revision,
          superseded,
          includesSuperseded,
          events,
        })),
      [
        {
          revision: revisions[1].id,
          superseded: 1,
          includesSuperseded: 0,
          events: 1,
        },
        {
          revision: revisions[2].id,
          superseded: 0,
          includesSuperseded: 1,
          events: 1,
        },
      ],
      'the superseded write and the revision that names it are counted',
    );
  });

  test('a group whose content equals HEAD records no revision but moves the cursor', async (assert) => {
    let target = recorder();
    let initial = await recordInitial(target);
    let same = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(0),
    });
    await feed(target, [same], T0 + quietPeriodMs);
    let revisions = await history();
    assert.strictEqual(revisions.length, 1);
    assert.deepEqual(await state(), {
      cursorSeq: same.seq,
      head: revisions[0].id,
    });
    assert.notStrictEqual(same.seq, initial.seq);
  });

  test('a revert carries the revert trailers and is never coalesced', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let [initial] = await history();
    let edit = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"edited"}')],
      occurredAt: at(0),
    });
    // Captured before the revert writes, so the edit is kept.
    await feed(target, [edit]);
    let revert = await event({
      author: BOB,
      intent: {
        kind: 'revert',
        revision: initial.id,
        path: 'Author/',
        forced: false,
      },
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(500),
    });
    await feed(target, [revert], T0 + 500 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(
      revisions.length,
      3,
      'the revert is not coalesced with the edit',
    );
    assert.deepEqual(revisions[1].trailers.journalSeq, [`${edit.seq}`]);
    let reverted = revisions[2];
    assert.strictEqual(
      subjectOf(reverted),
      `Revert Author/ to ${initial.id.slice(0, 7)}`,
    );
    assert.deepEqual(reverted.trailers.revertOf, [initial.id]);
    assert.deepEqual(reverted.trailers.revertForced, ['false']);
    assert.deepEqual(reverted.trailers.journalSeq, [`${revert.seq}`]);
    assert.strictEqual(await show(reverted.id, PATH), '{"v":"initial"}');
  });

  test('events at or below the cursor are ignored', async (assert) => {
    let before = await event({
      author: ALICE,
      changes: [await put('old.json', '{}', 'A')],
      occurredAt: at(0),
    });
    let after = await event({
      author: ALICE,
      changes: [await put('new.json', '{}', 'A')],
      occurredAt: at(100),
    });
    await setCursor(database.db, realm, { xid: before.xid, seq: before.seq });
    let target = recorder();
    // A clock past the initial snapshot's walk, which runs on the database's.
    await feed(target, [before, after, before], Date.now() + 2 * maxAgeMs);
    let [snapshot, revision, ...rest] = await history();
    assert.deepEqual(rest, []);
    assert.strictEqual(subjectOf(snapshot), 'Initial snapshot');
    assert.deepEqual(
      snapshot.changedPaths,
      ['old.json'],
      'the realm has no HEAD, so its files are snapshotted first',
    );
    assert.deepEqual(revision.trailers.journalSeq, [`${after.seq}`]);
    assert.deepEqual(revision.changedPaths, ['new.json']);
  });

  test('a recorder that starts after a crash between a commit and its cursor update skips the events that commit covers', async (assert) => {
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    let crashed = recorder({
      before: async (step) => {
        if (step === 'cursor') {
          throw new Error('simulated crash');
        }
      },
    });
    await feed(crashed, [edit], T0 + quietPeriodMs);
    assert.strictEqual(fatals.length, 1);
    assert.true(fatals[0] instanceof RecorderFatalError);
    assert.deepEqual(await state(), { cursorSeq: 0, head: null });

    let next = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(1000),
    });
    let restarted = recorder();
    await feed(restarted, [edit, next], T0 + 1000 + quietPeriodMs);
    let revisions = await history();
    assert.deepEqual(await coveredSeqs(revisions), [[edit.seq], [next.seq]]);
    assert.deepEqual(await state(), {
      cursorSeq: next.seq,
      head: revisions[1].id,
    });
    assert.deepEqual(Object.keys(await pathState()), ['a.json', 'b.json']);
  });

  test('a superseded path remembered across a restart is named by the next revision that records it', async (assert) => {
    let first = recorder();
    await recordInitial(first);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let patch = await event({
      author: ALICE,
      channel: 'ai-assistant',
      agent: AGENT,
      room: ROOM,
      correlationId: 'tool-call-3',
      changes: [await put(PATH, '{"v":"ai"}')],
      occurredAt: at(300),
    });
    // The user's revision commits; the task stops before the AI's.
    await feed(first, [edit], T0 + quietPeriodMs);
    await first.stop();
    let restarted = recorder();
    await feed(restarted, [patch], T0 + 300 + quietPeriodMs);

    let [, userRevision, aiRevision] = await history();
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(aiRevision.trailers.includesSuperseded, [
      `${userRevision.id} ${PATH}`,
    ]);
  });

  test('a path superseded twice before capture is named for each superseding revision, newest first, by the revision that records it', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let firstPatch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 300);
    let secondPatch = await aiPatch('tool-call-2', '{"v":"ai-2"}', 600);
    await feed(
      target,
      [edit, firstPatch, secondPatch],
      T0 + 600 + quietPeriodMs,
    );

    let revisions = await history();
    assert.strictEqual(revisions.length, 4);
    let [, userRevision, firstRevision, secondRevision] = revisions;
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(firstRevision.trailers.superseded, [PATH]);
    assert.deepEqual(secondRevision.trailers.includesSuperseded, [
      `${firstRevision.id} ${PATH}`,
      `${userRevision.id} ${PATH}`,
    ]);
    assert.strictEqual(await show(secondRevision.id, PATH), '{"v":"ai-2"}');
  });

  test('a path superseded twice is named for both across a restart before the revision that records it', async (assert) => {
    let first = recorder();
    await recordInitial(first);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    let firstPatch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 300);
    let secondPatch = await aiPatch('tool-call-2', '{"v":"ai-2"}', 600);
    // Both superseded revisions commit; the task stops before the third.
    await feed(first, [edit, firstPatch], T0 + 300 + quietPeriodMs);
    await first.stop();
    let restarted = recorder();
    await feed(restarted, [secondPatch], T0 + 600 + quietPeriodMs);

    let [, userRevision, firstRevision, secondRevision] = await history();
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(firstRevision.trailers.superseded, [PATH]);
    assert.deepEqual(secondRevision.trailers.includesSuperseded, [
      `${firstRevision.id} ${PATH}`,
      `${userRevision.id} ${PATH}`,
    ]);
  });

  test('a superseded path that a later write changing nothing has settled stays settled across a restart', async (assert) => {
    let first = recorder();
    await recordInitial(first);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    // Bob puts the first content back before the edit is captured: the
    // edit is superseded, and Bob's write changes nothing at HEAD, so it
    // records no revision.
    let restore = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(300),
    });
    await feed(first, [edit, restore], T0 + 300 + quietPeriodMs);
    let firstPatch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 600);
    let secondPatch = await aiPatch('tool-call-2', '{"v":"ai-2"}', 900);
    await feed(first, [firstPatch], T0 + 600 + quietPeriodMs);
    await first.stop();
    let restarted = recorder();
    await feed(restarted, [secondPatch], T0 + 900 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 4, "Bob's write records no revision");
    let [, userRevision, firstRevision, secondRevision] = revisions;
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.deepEqual(firstRevision.trailers.superseded, [PATH]);
    assert.deepEqual(
      secondRevision.trailers.includesSuperseded,
      [`${firstRevision.id} ${PATH}`],
      "the user's edit was settled by Bob's write, so only the AI's first patch is named",
    );
  });

  test("a superseded path stays settled across a restart after the journal's retention deleted the events that settled it", async (assert) => {
    let first = recorder();
    await recordInitial(first);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"alice"}')],
      occurredAt: at(0),
    });
    // Bob puts the first content back before the edit is captured, which
    // settles it with no revision.
    let restore = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(300),
    });
    await feed(first, [edit, restore], T0 + 300 + quietPeriodMs);
    await first.stop();
    // T0 is older than the retention period, and the cursor has passed
    // every event.
    await holdLease(HOLDER);
    assert.strictEqual(
      await expireJournal({ db: database.db, holder: HOLDER }),
      3,
      'every event so far is deleted',
    );

    let restarted = recorder();
    let patch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 600);
    await feed(restarted, [patch], T0 + 600 + quietPeriodMs);

    let [, userRevision, patchRevision] = await history();
    assert.deepEqual(userRevision.trailers.superseded, [PATH]);
    assert.strictEqual(
      patchRevision.trailers.includesSuperseded,
      undefined,
      "the user's edit was settled before its events expired, so it isn't named",
    );
  });

  test('two supersessions of a path that writes changing nothing have each settled stay settled across a restart', async (assert) => {
    let first = recorder();
    await recordInitial(first);
    // Bob puts the first content back before each AI patch is captured: each
    // patch is superseded, and each of Bob's writes changes nothing at HEAD,
    // so it records no revision and settles the patch before it.
    let firstPatch = await aiPatch('tool-call-1', '{"v":"ai-1"}', 0);
    let firstRestore = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(300),
    });
    await feed(first, [firstPatch, firstRestore], T0 + 300 + quietPeriodMs);
    let secondPatch = await aiPatch('tool-call-2', '{"v":"ai-2"}', 600);
    let secondRestore = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"initial"}')],
      occurredAt: at(900),
    });
    await feed(first, [secondPatch, secondRestore], T0 + 900 + quietPeriodMs);
    await first.stop();
    let restarted = recorder();
    let thirdPatch = await aiPatch('tool-call-3', '{"v":"ai-3"}', 1200);
    await feed(restarted, [thirdPatch], T0 + 1200 + quietPeriodMs);

    let revisions = await history();
    assert.strictEqual(revisions.length, 4, "Bob's writes record no revision");
    let [, firstRevision, secondRevision, thirdRevision] = revisions;
    assert.deepEqual(firstRevision.trailers.superseded, [PATH]);
    assert.deepEqual(secondRevision.trailers.superseded, [PATH]);
    assert.strictEqual(
      thirdRevision.trailers.includesSuperseded,
      undefined,
      "each AI patch was settled by Bob's write after it, so neither is named",
    );
  });

  test("a failure in the realm's own files stalls the realm without ending the task", async (assert) => {
    let target = recorder();
    let bad = await event({
      author: ALICE,
      changes: [{ path: '../outside.json', status: 'A' }],
      occurredAt: at(0),
    });
    await feed(target, [bad], T0 + quietPeriodMs);
    assert.strictEqual(target.state, 'stalled');
    assert.deepEqual(fatals, []);
    let [row] = await database.db.execute(
      `SELECT status, stalled_reason FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    assert.strictEqual(row.status, 'stalled');
    assert.true(String(row.stalled_reason).includes('../outside.json'));
    assert.strictEqual(
      target.idleSince(),
      undefined,
      'a stalled recorder is never dropped as idle',
    );

    let again = recorder();
    let later = await event({
      author: ALICE,
      changes: [await put('fine.json', '{}', 'A')],
      occurredAt: at(1000),
    });
    await feed(again, [later], T0 + 1000 + quietPeriodMs);
    assert.strictEqual(again.state, 'stalled', 'a stalled realm stays stalled');
  });

  test('a realm whose repo is in the SHA-1 object format stalls, nothing is written to the repo, and scripts/restore.ts refuses it', async (assert) => {
    execFileSync('git', [
      'init',
      '--quiet',
      '--bare',
      '--object-format=sha1',
      gitDir,
    ]);
    let target = recorder();
    let write = await event({
      author: ALICE,
      changes: [await put('card.json', '{}', 'A')],
      occurredAt: at(0),
    });
    await feed(target, [write], T0 + quietPeriodMs);
    assert.strictEqual(target.state, 'stalled');
    assert.deepEqual(fatals, []);
    let [row] = await database.db.execute(
      `SELECT status, stalled_reason FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    assert.strictEqual(row.status, 'stalled');
    assert.true(String(row.stalled_reason).includes('not a SHA-256 repo'));
    assert.strictEqual(
      (await git(gitDir, 'count-objects')).trim(),
      '0 objects, 0 kilobytes',
    );

    let run = await restore();
    assert.strictEqual(run.code, 1, 'a SHA-1 repo is refused');
    assert.true(run.log.includes('is a SHA-1 repo'), run.log);
    assert.strictEqual(await statusOf(), 'stalled');
  });

  test('a task that has lost the lease leaves a failing realm unstalled', async (assert) => {
    await holdLease('another-task');
    let target = recorder();
    let bad = await event({
      author: ALICE,
      changes: [{ path: '../outside.json', status: 'A' }],
      occurredAt: at(0),
    });
    await feed(target, [bad], T0 + quietPeriodMs);
    assert.strictEqual(fatals.length, 1);
    assert.true(fatals[0] instanceof LeaseLostError);
    assert.strictEqual(target.state, 'stopped');
    assert.strictEqual(await statusOf(), 'ok');
  });

  test('a lost repo stalls only its realm, and the other realms record on', async (assert) => {
    let io = new Semaphore(4);
    let target = recorder({ io });
    await recordInitial(target);

    let otherDir = join(root, 'other-realm');
    await mkdir(otherDir, { recursive: true });
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/other-realm/',
    });
    let otherRecorder = new Recorder({
      db: database.db,
      realm: { id: other.id, url: other.url, directory: otherDir, shard: 0 },
      historyRoot,
      holder: HOLDER,
      io,
      onFatal: (error) => fatals.push(error),
    });
    recorders.push(otherRecorder);

    await rm(gitDir, { recursive: true, force: true });

    let lost = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"after the loss"}')],
      occurredAt: at(0),
    });
    await writeFile(join(otherDir, 'note.json'), '{"n":1}');
    let otherWrite = await appendEvent(database.db, other, {
      author: BOB,
      changes: [
        {
          path: 'note.json',
          status: 'A',
          contentHash: computeContentHash('{"n":1}'),
          size: 7,
        },
      ],
      occurredAt: at(0),
    });
    await target.record(lost);
    await otherRecorder.record(otherWrite);
    target.tick(T0 + quietPeriodMs);
    otherRecorder.tick(T0 + quietPeriodMs);
    await target.settled();
    await otherRecorder.settled();

    assert.strictEqual(target.state, 'stalled');
    assert.deepEqual(fatals, [], 'the task carries on');
    let [row] = await database.db.execute(
      `SELECT status, stalled_reason FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    assert.strictEqual(row.status, 'stalled');
    assert.true(
      String(row.stalled_reason).length > 0,
      `the reason is kept (${row.stalled_reason})`,
    );
    assert.strictEqual(otherRecorder.state, 'running');
    let otherGitDir = repoPath(historyRoot, other.id);
    let [otherRevision] = await readRevisions(otherGitDir, [MAIN_REF]);
    assert.strictEqual(
      (
        await runGit(otherGitDir, ['show', `${otherRevision.id}:note.json`])
      ).toString(),
      '{"n":1}',
      'the other realm recorded its write',
    );
    // The stalled recorder had written the write's objects to a directory
    // that is no longer a repo.
    await rm(gitDir, { recursive: true, force: true });
  });

  test('a repo restored from a backup records the events after its HEAD again, once scripts/restore.ts points the state at it', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let second = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"backed up"}')],
      occurredAt: at(0),
    });
    await feed(target, [second], T0 + quietPeriodMs);
    let backupHead = await readMain(gitDir);
    let backup = join(root, 'backup.git');
    await cp(gitDir, backup, { recursive: true });

    let third = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(60_000),
    });
    let fourth = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":"lost"}')],
      occurredAt: at(120_000),
    });
    await feed(target, [third], T0 + 60_000 + quietPeriodMs);
    await feed(target, [fourth], T0 + 120_000 + quietPeriodMs);

    let refused = await restore();
    assert.strictEqual(refused.code, 1, 'a realm that records is refused');
    assert.true(refused.log.includes("isn't stalled"), refused.log);

    await rm(gitDir, { recursive: true, force: true });
    let fifth = await event({
      author: BOB,
      changes: [await put(PATH, '{"v":"after the loss"}')],
      occurredAt: at(180_000),
    });
    await feed(target, [fifth], T0 + 180_000 + quietPeriodMs);
    assert.strictEqual(target.state, 'stalled');

    await rm(gitDir, { recursive: true, force: true });
    await cp(backup, gitDir, { recursive: true });
    let run = await restore();
    assert.strictEqual(run.code, 0, `the script succeeds (log: ${run.log})`);
    assert.true(run.log.includes('events to record again: 3'), run.log);
    let [row] = await database.db.execute(
      `SELECT status, stalled_reason, gap_pending,
              sweep_requested_at IS NOT NULL AS sweep_requested
       FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    assert.deepEqual(
      { ...row },
      {
        status: 'ok',
        stalled_reason: null,
        gap_pending: true,
        sweep_requested: true,
      },
    );
    assert.deepEqual(await state(), {
      cursorSeq: second.seq,
      head: backupHead!,
    });
    assert.deepEqual(await pathState(), {
      [PATH]: {
        hash: computeContentHash('{"v":"backed up"}'),
        size: '{"v":"backed up"}'.length,
        object: (
          await git(gitDir, 'rev-parse', `${backupHead}:${PATH}`)
        ).trim(),
      },
    });

    // A task that takes the realm over reads its events from the cursor.
    let again = recorder();
    await feed(again, [third], T0 + 60_000 + quietPeriodMs);
    await feed(again, [fourth], T0 + 120_000 + quietPeriodMs);
    await feed(again, [fifth], T0 + 180_000 + quietPeriodMs);
    assert.strictEqual(again.state, 'running');
    let head = (await readMain(gitDir))!;
    assert.strictEqual(await show(head, PATH), '{"v":"after the loss"}');
    assert.strictEqual(await show(head, 'b.json'), '{"b":1}');
    let revisions = await history();
    assert.strictEqual(revisions[1].id, backupHead, 'built on the backup');
    assert.deepEqual(await coveredSeqs(revisions.slice(2)), [
      [third.seq],
      [fourth.seq],
      [fifth.seq],
    ]);
    assert.deepEqual(await state(), { cursorSeq: fifth.seq, head });
    assert.deepEqual(fatals, []);
  });

  test('scripts/restore.ts keeps an event with a lower seq that comes after the last one the repo covers', async (assert) => {
    // Overlapping writes commit out of seq order: `later` takes the lower seq
    // but commits after `covered`.
    let later = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(0),
    });
    let covered = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    for (let [appended, xid] of [
      [covered, '200'],
      [later, '300'],
    ] as const) {
      await database.db.execute(
        `UPDATE realm_change_events SET xid = $2::xid8 WHERE seq = $1`,
        { bind: [appended.seq, xid] },
      );
      appended.xid = xid;
    }
    let target = recorder();
    await feed(target, [covered], T0 + quietPeriodMs);
    await target.stop();
    await database.db.execute(
      `UPDATE realm_history_state SET status = 'stalled' WHERE realm_id = $1`,
      { bind: [realm.id] },
    );

    let run = await restore();
    assert.strictEqual(run.code, 0, `the script succeeds (log: ${run.log})`);
    assert.deepEqual(await cursorOf(), { xid: '200', seq: covered.seq });
    assert.true(run.log.includes('events to record again: 1'), run.log);
  });

  test('an event queued while its recorder loads survives the cursor moving under the load', async (assert) => {
    let first = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    // A commit lands without its cursor update, as after a crash.
    let crashed = recorder({
      before: async (step) => {
        if (step === 'cursor') {
          throw new Error('simulated crash');
        }
      },
    });
    await feed(crashed, [first], T0 + quietPeriodMs);
    let [revision] = await history();
    let second = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(1000),
    });
    // The next recorder's load catches up with that commit, and another
    // task moves the cursor past it first.
    let raced = false;
    let target = recorder({
      before: async (step) => {
        if (step !== 'cursor' || raced) {
          return;
        }
        raced = true;
        await database.db.execute(
          `UPDATE realm_history_state
           SET cursor_xid = $2::xid8, cursor_seq = $3, head = $4
           WHERE realm_id = $1`,
          { bind: [realm.id, first.xid, first.seq, revision.id] },
        );
      },
    });
    await feed(target, [second], T0 + 1000 + quietPeriodMs);

    assert.true(raced);
    assert.strictEqual(fatals.length, 1, 'only the crash is fatal');
    assert.strictEqual(target.state, 'running');
    let revisions = await history();
    assert.deepEqual(await coveredSeqs(revisions), [[first.seq], [second.seq]]);
    assert.deepEqual(await state(), {
      cursorSeq: second.seq,
      head: revisions[1].id,
    });
  });

  test('a revision covers its events in journal order, by transaction before seq', async (assert) => {
    // The earlier write's transaction takes its xid, then waits while a
    // later write's commits: the earlier event has the lower xid and the
    // higher seq.
    let aChange = await put('a.json', '{"a":1}', 'A');
    let bChange = await put('b.json', '{"b":1}', 'A');
    let began!: () => void;
    let begun = new Promise<void>((resolve) => (began = resolve));
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let pending = database.another().withTransaction(async (query) => {
      await query(['SELECT pg_current_xact_id()']);
      began();
      await released;
      return appendEventOn(query, realm, {
        author: ALICE,
        changes: [aChange],
        occurredAt: at(0),
      });
    });
    await begun;
    let later = await event({
      author: ALICE,
      changes: [bChange],
      occurredAt: at(500),
    });
    release();
    let earlier = await pending;
    assert.true(
      earlier.seq > later.seq,
      'the earlier event has the higher seq',
    );
    assert.true(BigInt(earlier.xid) < BigInt(later.xid), 'and the lower xid');

    // One recorder commits both, in journal order, and crashes before its
    // cursor update.
    let crashed = recorder({
      before: async (step) => {
        if (step === 'cursor') {
          throw new Error('simulated crash');
        }
      },
    });
    await feed(crashed, [earlier, later], T0 + 500 + quietPeriodMs);
    let [revision] = await history();
    assert.deepEqual(revision.trailers.journalSeq, [
      `${earlier.seq}-${later.seq}`,
    ]);

    // The next recorder's HEAD check, as it loads, moves the cursor to the
    // last of them in journal order, so neither is handled again.
    let restarted = recorder();
    await feed(restarted, [earlier]);
    assert.deepEqual(await cursorOf(), { xid: later.xid, seq: later.seq });
    await feed(restarted, [later], T0 + 10_000);
    assert.strictEqual((await history()).length, 1);
  });

  test('the HEAD check finds the furthest event by xid, not its text', async (assert) => {
    let first = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    let second = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(500),
    });
    // "100" sorts before "99" as text.
    for (let [appended, xid] of [
      [first, '99'],
      [second, '100'],
    ] as const) {
      await database.db.execute(
        `UPDATE realm_change_events SET xid = $2::xid8 WHERE seq = $1`,
        { bind: [appended.seq, xid] },
      );
      appended.xid = xid;
    }
    let target = recorder();
    await feed(target, [first, second], T0 + 500 + quietPeriodMs);
    await target.stop();
    assert.strictEqual((await history()).length, 2);

    // Postgres is behind the repo by both revisions.
    await database.db.execute(
      `UPDATE realm_history_state
       SET cursor_xid = '0', cursor_seq = 0, head = NULL WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    await database.db.execute(
      `DELETE FROM realm_history_path_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    await put('b.json', '{"b":2}');
    await feed(recorder(), [first], T0 + 10_000);
    assert.deepEqual(await cursorOf(), { xid: '100', seq: second.seq });
  });

  test('a change to a path history cannot hold is left out, and the rest of its event is recorded', async (assert) => {
    let target = recorder();
    let batch = await event({
      author: ALICE,
      changes: [
        await put('Author/a.json', '{"a":1}', 'A'),
        await put('vendor/.git/config', '[core]', 'A'),
        await put('vendor/GIT~1', 'x', 'A'),
        await put(`Logs/${SIZE_ONLY_MARKER_NAME}`, 'not a marker', 'A'),
        await put('line\nbreak.json', '{}', 'A'),
      ],
      occurredAt: at(0),
    });
    await feed(target, [batch], T0 + quietPeriodMs);
    assert.strictEqual(target.state, 'running');
    let [revision] = await history();
    assert.strictEqual(subjectOf(revision), 'Add Author/a.json');
    assert.deepEqual(revision.trailers.journalSeq, [`${batch.seq}`]);
    assert.deepEqual(Object.keys(await pathState()), ['Author/a.json']);

    // A recorder that loads the repo afresh records a file beside the one
    // that took the reserved name.
    await target.stop();
    let restarted = recorder();
    let next = await event({
      author: ALICE,
      changes: [await put('Logs/today.json', '{}', 'A')],
      occurredAt: at(10_000),
    });
    await feed(restarted, [next], T0 + 10_000 + quietPeriodMs);
    assert.strictEqual(restarted.state, 'running');
    assert.deepEqual(
      (await git(gitDir, 'ls-tree', '-r', '--name-only', MAIN_REF))
        .trim()
        .split('\n'),
      ['Author/a.json', 'Logs/today.json'],
    );
  });

  for (let restart of [false, true]) {
    test(`a write superseded by one that changed nothing is named by no later revision${restart ? ', across a restart' : ''}`, async (assert) => {
      let target = recorder();
      await recordInitial(target);
      let edit = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":"alice"}')],
        occurredAt: at(0),
      });
      let undo = await event({
        author: BOB,
        changes: [await put(PATH, '{"v":"initial"}')],
        occurredAt: at(300),
      });
      // Both land before either is captured: the edit is superseded, and
      // the undo leaves the path as HEAD has it.
      await feed(target, [edit, undo], T0 + 300 + quietPeriodMs);
      let revisions = await history();
      assert.strictEqual(revisions.length, 2);
      assert.deepEqual(revisions[1].trailers.superseded, [PATH]);
      assert.deepEqual(await state(), {
        cursorSeq: undo.seq,
        head: revisions[1].id,
      });

      if (restart) {
        await target.stop();
        target = recorder();
      }
      let later = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":"later"}')],
        occurredAt: at(10_000),
      });
      await feed(target, [later], T0 + 10_000 + quietPeriodMs);
      revisions = await history();
      assert.strictEqual(revisions.length, 3);
      assert.strictEqual(
        revisions[2].trailers.includesSuperseded,
        undefined,
        "the edit's bytes were replaced by the undo, not by this write",
      );
    });
  }

  test('a full queue makes the consumer wait', async (assert) => {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let captures = 0;
    let target = recorder({
      maxQueuedEvents: 1,
      before: async (step) => {
        if (step === 'capture') {
          captures++;
          await released;
        }
      },
    });
    let events: ChangeEvent[] = [];
    for (let i = 0; i < 3; i++) {
      events.push(
        await event({
          author: ALICE,
          changes: [await put(`card-${i}.json`, `{"i":${i}}`, 'A')],
          occurredAt: at(i * 100),
        }),
      );
    }
    await target.record(events[0]);
    await waitUntil(() => captures === 1, { what: 'the first capture' });
    await target.record(events[1]);
    let queuedThird = false;
    let third = target.record(events[2]).then(() => (queuedThird = true));
    await sleep(50);
    assert.false(queuedThird, 'the third event waits for room in the queue');

    release();
    await third;
    target.tick(T0 + 200 + quietPeriodMs);
    await target.settled();
    let [revision] = await history();
    assert.deepEqual(revision.trailers.journalSeq, [
      `${events[0].seq}-${events[2].seq}`,
    ]);
    assert.deepEqual(revision.trailers.writeCount, ['3']);
  });

  test('a background job runs once nothing is captured, given the HEAD the recorder holds', async (assert) => {
    let target = recorder();
    await recordInitial(target);
    let edit = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":1}')],
      occurredAt: at(0),
    });
    await feed(target, [edit]);
    let contexts: BackgroundContext[] = [];
    let job = {
      kind: 'test',
      run: async (context: BackgroundContext) => void contexts.push(context),
    };

    assert.strictEqual(
      await target.runBackground(job),
      'skipped',
      'an open group skips the job',
    );
    assert.deepEqual(contexts, []);

    target.tick(T0 + quietPeriodMs);
    await target.settled();
    let [, second] = await history();
    assert.strictEqual(await target.runBackground(job), 'ran');
    assert.strictEqual(contexts.length, 1);
    assert.strictEqual(contexts[0].head, second.id);
    assert.strictEqual(contexts[0].gitDir, gitDir);
    assert.false(contexts[0].signal.aborted);
  });

  test('a job that removes objects is skipped while the realm has a group open, and once started the realm records on while it runs', async (assert) => {
    let target = recorder();
    let initial = await recordInitial(target);
    let first = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":1}')],
      occurredAt: at(0),
    });
    await feed(target, [first]);
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let contexts: BackgroundContext[] = [];
    let job = {
      kind: 'maintain',
      removesObjects: true,
      run: async (context: BackgroundContext) => {
        contexts.push(context);
        await released;
      },
    };
    assert.strictEqual(
      await target.runBackground(job),
      'skipped',
      'an open group skips the job',
    );
    assert.deepEqual(contexts, []);
    target.tick(T0 + quietPeriodMs);
    await target.settled();

    let running = target.runBackground(job);
    assert.strictEqual(contexts.length, 1, 'the job started at once');
    assert.notStrictEqual(contexts[0].removal, undefined);
    let second = await event({
      author: ALICE,
      changes: [await put(PATH, '{"v":2}')],
      occurredAt: at(quietPeriodMs * 2),
    });
    await feed(target, [second], T0 + quietPeriodMs * 3);
    assert.deepEqual(
      await coveredSeqs(await history()),
      [[initial.seq], [first.seq], [second.seq]],
      'the realm committed a revision while the job ran',
    );
    assert.false(contexts[0].signal.aborted);

    release();
    assert.strictEqual(await running, 'ran');
    // The job's removal has ended, so another can begin.
    beginObjectRemoval(gitDir).end();

    await assert.rejects(
      target.runBackground({
        ...job,
        run: async () => {
          throw new Error('the pass failed');
        },
      }),
      /the pass failed/,
    );
    beginObjectRemoval(gitDir).end();
    assert.strictEqual(
      await target.runBackground({ ...job, run: async () => {} }),
      'ran',
      'a later pass runs',
    );
  });

  test('a background job asked for during a commit is skipped, and one asked for after it sees the new cursor', async (assert) => {
    let during: Promise<BackgroundOutcome> | undefined;
    let ran = false;
    let target: Recorder = recorder({
      before: async (step) => {
        if (step === 'cursor' && !during) {
          during = target.runBackground({
            kind: 'during',
            run: async () => void (ran = true),
          });
        }
      },
    });
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    await feed(target, [edit], T0 + quietPeriodMs);

    assert.strictEqual(await during, 'skipped');
    assert.false(ran);
    let seen: { cursorSeq: number; head: string | null }[] = [];
    assert.strictEqual(
      await target.runBackground({
        kind: 'after',
        run: async () => void seen.push(await state()),
      }),
      'ran',
    );
    let [revision] = await history();
    assert.deepEqual(seen, [{ cursorSeq: edit.seq, head: revision.id }]);
  });

  test('a background job with events queued behind it is skipped, and the events are recorded', async (assert) => {
    let target = recorder();
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let started = false;
    let blocking = target.runBackground({
      kind: 'blocking',
      run: async () => {
        started = true;
        await released;
      },
    });
    await waitUntil(() => started, { what: 'the first job to start' });
    let ran = false;
    let behind = target.runBackground({
      kind: 'behind',
      run: async () => void (ran = true),
    });
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    await target.record(edit);

    release();
    assert.strictEqual(await blocking, 'ran');
    assert.strictEqual(await behind, 'skipped');
    assert.false(ran);
    target.tick(T0 + quietPeriodMs);
    await target.settled();
    assert.deepEqual(await coveredSeqs(await history()), [[edit.seq]]);
  });

  test('a background job asked for while the realm has an event in hand is skipped at once', async (assert) => {
    // Without the fix this waits forever rather than failing.
    assert.timeout(10_000);
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let capturing = false;
    let target = recorder({
      before: async (step) => {
        if (step === 'capture') {
          capturing = true;
          await released;
        }
      },
    });
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    await target.record(edit);
    await waitUntil(() => capturing, { what: 'the capture to start' });
    let ran = false;
    let job = () =>
      target.runBackground({
        kind: 'test',
        run: async () => void (ran = true),
      });

    assert.strictEqual(await job(), 'skipped', 'while the event is captured');
    release();
    await target.settled();
    assert.strictEqual(
      await job(),
      'skipped',
      'while the event waits in the open group',
    );
    target.tick(T0 + quietPeriodMs);
    await target.settled();
    assert.strictEqual(await job(), 'ran', 'once the event is committed');
    assert.true(ran);
  });

  test('a background job holds no I/O permit, so other realms record beside it', async (assert) => {
    let io = new Semaphore(1);
    let target = recorder({ io });
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/other/',
      diskId: 'test-user/other',
    });
    let otherDir = join(root, 'other');
    await mkdir(otherDir, { recursive: true });
    let neighbour = new Recorder({
      db: database.db,
      realm: { id: other.id, url: other.url, directory: otherDir, shard: 0 },
      historyRoot,
      holder: HOLDER,
      io,
      onFatal: (error) => fatals.push(error),
    });
    recorders.push(neighbour);
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let started = false;
    let job = target.runBackground({
      kind: 'long',
      run: async () => {
        started = true;
        await released;
      },
    });
    await waitUntil(() => started, { what: 'the job to start' });

    await writeFile(join(otherDir, 'card.json'), '{}');
    let edit = await appendEvent(database.db, other, {
      author: ALICE,
      changes: [
        {
          path: 'card.json',
          status: 'A',
          contentHash: computeContentHash('{}'),
          size: 2,
        },
      ],
      occurredAt: at(0),
    });
    await neighbour.record(edit);
    neighbour.tick(T0 + quietPeriodMs);
    await neighbour.settled();
    let [row] = await database.db.execute(
      `SELECT cursor_seq::text AS cursor_seq FROM realm_history_state
       WHERE realm_id = $1`,
      { bind: [other.id] },
    );
    assert.strictEqual(
      Number(row.cursor_seq),
      edit.seq,
      'the other realm recorded while the job ran',
    );

    release();
    assert.strictEqual(await job, 'ran');
    assert.deepEqual(fatals, []);
  });

  test('stopping a recorder aborts its background job, waits for it, and drops the jobs queued behind it', async (assert) => {
    let target = recorder();
    let started = false;
    let finished = false;
    let job = target.runBackground({
      kind: 'long',
      run: async ({ signal }) => {
        started = true;
        await new Promise((resolve) =>
          signal.addEventListener('abort', resolve),
        );
        await sleep(20);
        finished = true;
      },
    });
    await waitUntil(() => started, { what: 'the job to start' });
    let queued = target.runBackground({ kind: 'queued', run: async () => {} });

    await target.stop();
    assert.true(finished, 'the stop waited for the job');
    assert.strictEqual(await job, 'unavailable', 'it was cut short');
    assert.strictEqual(await queued, 'unavailable');
    assert.strictEqual(
      await target.runBackground({ kind: 'late', run: async () => {} }),
      'unavailable',
    );
  });

  for (let ending of ['throws', 'returns'] as const) {
    test(`a background job gives way when its realm's queue fills, and counts as skipped when it then ${ending}`, async (assert) => {
      // Without the fix this waits forever rather than failing.
      assert.timeout(10_000);
      let target = recorder({ maxQueuedEvents: 2 });
      let started = false;
      let job = target.runBackground({
        kind: 'long',
        stallOnFailure: true,
        run: async ({ signal }) => {
          started = true;
          await new Promise((resolve) =>
            signal.addEventListener('abort', resolve),
          );
          if (ending === 'throws') {
            throw signal.reason;
          }
        },
      });
      await waitUntil(() => started, { what: 'the job to start' });
      let events: ChangeEvent[] = [];
      for (let i = 0; i < 3; i++) {
        events.push(
          await event({
            author: ALICE,
            changes: [await put(`card-${i}.json`, `{"i":${i}}`, 'A')],
            occurredAt: at(i * 100),
          }),
        );
      }
      for (let next of events) {
        await target.record(next);
      }

      assert.strictEqual(await job, 'skipped');
      assert.strictEqual(target.state, 'running', 'the realm did not stall');
      target.tick(T0 + 200 + quietPeriodMs);
      await target.settled();
      assert.deepEqual(await coveredSeqs(await history()), [
        events.map(({ seq }) => seq),
      ]);
      assert.deepEqual(fatals, []);
    });
  }

  test('a failing background job fails alone, unless its kind stalls the realm', async (assert) => {
    let target = recorder();
    let boom = async () => {
      throw new Error('boom');
    };

    await assert.rejects(
      target.runBackground({ kind: 'broken', run: boom }),
      /boom/,
    );
    assert.strictEqual(target.state, 'running');
    assert.strictEqual(await statusOf(), 'ok');
    await recordInitial(target);
    assert.strictEqual((await history()).length, 1, 'the realm records on');

    await assert.rejects(
      target.runBackground({ kind: 'broken', stallOnFailure: true, run: boom }),
      /boom/,
    );
    assert.strictEqual(target.state, 'stalled');
    assert.strictEqual(await statusOf(), 'stalled');
    assert.strictEqual(
      await target.runBackground({ kind: 'after', run: async () => {} }),
      'unavailable',
    );
    assert.deepEqual(fatals, []);
  });

  test('a recorder counts its own revisions and those its HEAD check finds', async (assert) => {
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    let crashed = recorder({
      before: async (step) => {
        if (step === 'cursor') {
          throw new Error('simulated crash');
        }
      },
    });
    await feed(crashed, [edit], T0 + quietPeriodMs);
    assert.strictEqual(fatals.length, 1);

    let counts: number[] = [];
    let next = await event({
      author: BOB,
      changes: [await put('b.json', '{"b":1}', 'A')],
      occurredAt: at(1000),
    });
    let restarted = recorder({ onCommits: (count) => counts.push(count) });
    await feed(restarted, [edit, next], T0 + 1000 + quietPeriodMs);

    assert.strictEqual((await history()).length, 2);
    assert.deepEqual(
      counts,
      [1, 1],
      'the crashed revision, found by the HEAD check, then its own',
    );
  });

  test('stopping a recorder mid-commit lets the commit finish', async (assert) => {
    let stopping: Promise<void> | undefined;
    let target: Recorder = recorder({
      before: async (step) => {
        if (step === 'cursor' && !stopping) {
          stopping = target.stop();
        }
      },
    });
    let edit = await event({
      author: ALICE,
      changes: [await put('a.json', '{"a":1}', 'A')],
      occurredAt: at(0),
    });
    await target.record(edit);
    target.tick(T0 + quietPeriodMs);
    await waitUntil(() => stopping !== undefined, { what: 'the stop' });
    await stopping;

    assert.strictEqual(target.state, 'stopped');
    let [revision] = await history();
    assert.deepEqual(await state(), { cursorSeq: edit.seq, head: revision.id });
    assert.deepEqual(fatals, []);
  });
  module('sweeps', () => {
    const BOT = '@deploy_bot:localhost';
    const CREATOR = '@realm-creator:localhost';
    const COMMIT = 'abc1234def5678abc1234def5678abc1234def56';
    const SCAN = {
      kind: 'scan',
      source: 'cardstack/boxel',
      commit: COMMIT,
    } as const;
    const sweepJob = {
      kind: 'sweep',
      outsideQueue: true,
      run: (context: BackgroundContext) => context.sweep(),
    };

    // A tick past any walk a test has made: a sweep waits for the clock to
    // pass its walk's end, on the database's clock, by the maximum age.
    function past(): number {
      return Date.now() + 2 * maxAgeMs;
    }

    // Changes the realm's file with no event, as an edit that bypasses the
    // realm server does.
    async function onDisk(path: string, content: string): Promise<void> {
      let full = join(realmDir, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }

    async function sweepTimes(): Promise<{
      lastSweptAt: Date | null;
      sweepRequestedAt: Date | null;
    }> {
      let [row] = await database.db.execute(
        `SELECT last_swept_at, sweep_requested_at FROM realm_history_state
         WHERE realm_id = $1`,
        { bind: [realm.id] },
      );
      return {
        lastSweptAt: (row.last_swept_at as Date | null) ?? null,
        sweepRequestedAt: (row.sweep_requested_at as Date | null) ?? null,
      };
    }

    function deployScan(occurredAt: Date): Promise<ChangeEvent> {
      return event({
        author: BOT,
        channel: 'deploy',
        intent: SCAN,
        changes: [],
        occurredAt,
      });
    }

    test('a sweep records a file changed on disk with no event as unattributed external changes', async (assert) => {
      let target = recorder();
      let initial = await recordInitial(target);
      await onDisk('Author/fixed.json', '{"fixed":true}');
      await onDisk(PATH, '{"v":"edited on disk"}');

      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      target.tick(Date.now() - maxAgeMs);
      await target.settled();
      assert.strictEqual(
        (await history()).length,
        1,
        'the sweep waits for the clock to pass its walk by the maximum age',
      );

      target.tick(past());
      await target.settled();
      let [, swept, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(swept), 'Unattributed external changes');
      assert.deepEqual(swept.changedPaths, ['Author/fixed.json', PATH]);
      assert.deepEqual(swept.trailers.channel, ['system']);
      assert.deepEqual(swept.trailers.writeCount, ['0']);
      assert.strictEqual(swept.trailers.journalSeq, undefined);
      assert.strictEqual((await authorOf(swept.id)).name, 'boxel-system');
      assert.strictEqual(await show(swept.id, PATH), '{"v":"edited on disk"}');
      assert.deepEqual(
        await state(),
        { cursorSeq: initial.seq, head: swept.id },
        'the cursor stays where it was',
      );
      let paths = await pathState();
      assert.strictEqual(
        paths['Author/fixed.json'].hash,
        computeContentHash('{"fixed":true}'),
      );
      let { lastSweptAt } = await sweepTimes();
      assert.notStrictEqual(lastSweptAt, null, 'the sweep is recorded');

      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      target.tick(past());
      await target.settled();
      assert.strictEqual(
        (await history()).length,
        2,
        'a sweep that finds nothing different records nothing',
      );
      assert.true(
        (await sweepTimes()).lastSweptAt!.getTime() > lastSweptAt!.getTime(),
        'and records when it ran',
      );
      assert.deepEqual(fatals, []);
    });

    test('a sweep runs while the realm has events in hand, and leaves out the paths they change', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      let edit = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":"alice"}')],
        occurredAt: at(0),
      });
      await feed(target, [edit]);
      await onDisk('fixed.json', '{}');

      assert.strictEqual(
        await target.runBackground(sweepJob),
        'ran',
        'the open group does not skip the sweep',
      );
      target.tick(past());
      await target.settled();
      let [, swept, recorded, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(swept), 'Unattributed external changes');
      assert.deepEqual(swept.changedPaths, ['fixed.json']);
      assert.deepEqual(recorded.changedPaths, [PATH]);
      assert.deepEqual(recorded.trailers.journalSeq, [`${edit.seq}`]);
      assert.strictEqual((await authorOf(recorded.id)).name, ALICE);
    });

    test("a sweep that walked a deploy's files gives way to the deploy's scan, which reaches the journal before the sweep commits", async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await onDisk('deploy/a.json', '{"a":1}');
      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      // The deploy appends its scan once its copy is done, after the walk.
      let scan = await deployScan(at(1000));
      target.tick(past());
      await target.settled();
      assert.strictEqual(
        (await history()).length,
        1,
        'the sweep records nothing as unattributed',
      );

      await feed(target, [scan], past());
      let [, deploy, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(deploy), 'Deploy cardstack/boxel@abc1234');
      assert.deepEqual(deploy.changedPaths, ['deploy/a.json']);
    });

    test("a deploy scan records only the deploy's changes, leaving a write that lands while it walks to that write's revision", async (assert) => {
      let racing: ChangeEvent | undefined;
      let armed = false;
      let target = recorder({
        before: async (step) => {
          if (step === 'walk' && armed) {
            armed = false;
            racing = await event({
              author: ALICE,
              changes: [await put(PATH, '{"v":"alice"}')],
              occurredAt: at(2000),
            });
          }
        },
      });
      await recordInitial(target);
      await onDisk('deploy/a.json', '{"a":1}');
      await onDisk('deploy/b.json', '{"b":1}');
      let scan = await deployScan(at(1000));
      armed = true;

      await feed(target, [scan]);
      assert.notStrictEqual(racing, undefined, 'the write landed mid-sweep');
      await feed(target, [racing!], past());

      let [, deploy, edit, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(deploy), 'Deploy cardstack/boxel@abc1234');
      assert.deepEqual(deploy.changedPaths, ['deploy/a.json', 'deploy/b.json']);
      assert.deepEqual(deploy.trailers.channel, ['deploy']);
      assert.deepEqual(deploy.trailers.journalSeq, [`${scan.seq}`]);
      assert.strictEqual((await authorOf(deploy.id)).name, BOT);
      assert.deepEqual(edit.changedPaths, [PATH]);
      assert.deepEqual(edit.trailers.journalSeq, [`${racing!.seq}`]);
      assert.strictEqual(await show(edit.id, PATH), '{"v":"alice"}');
      assert.deepEqual(await state(), {
        cursorSeq: racing!.seq,
        head: edit.id,
      });
      assert.notStrictEqual(
        (await sweepTimes()).lastSweptAt,
        null,
        "the scan's sweep counts as the realm's sweep",
      );
    });

    test("a write whose event lands after the scan but before its sweep starts is left out of the scan's revision", async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await onDisk('deploy/a.json', '{"a":1}');
      let scan = await deployScan(at(1000));
      // In a rolling deploy, an old task's write lands at S+1.
      let late = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":"old task"}')],
        occurredAt: at(1001),
      });

      await feed(target, [scan, late], past());
      let [, deploy, edit, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.deepEqual(deploy.changedPaths, ['deploy/a.json']);
      assert.deepEqual(edit.changedPaths, [PATH]);
      assert.deepEqual(edit.trailers.journalSeq, [`${late.seq}`]);
      assert.strictEqual(await show(edit.id, PATH), '{"v":"old task"}');
    });

    test('a write that lands during the walk, whose event commits after the walk ends, is left out', async (assert) => {
      let landed: ChangeEventChange | undefined;
      let armed = false;
      let target = recorder({
        before: async (step) => {
          if (step === 'walk' && armed) {
            armed = false;
            landed = await put(PATH, '{"v":"racing"}');
          }
        },
      });
      await recordInitial(target);
      await onDisk('deploy/a.json', '{"a":1}');
      let scan = await deployScan(at(1000));
      armed = true;
      await feed(target, [scan]);
      assert.strictEqual(
        (await history()).length,
        1,
        'the scan waits for the clock to pass its walk',
      );

      let racing = await event({
        author: ALICE,
        changes: [landed!],
        occurredAt: at(1500),
      });
      await feed(target, [racing], past());
      let [, deploy, edit, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.deepEqual(deploy.changedPaths, ['deploy/a.json']);
      assert.deepEqual(edit.changedPaths, [PATH]);
      assert.strictEqual((await authorOf(edit.id)).name, ALICE);
    });

    test('a second identical deploy scan records nothing and moves the cursor past itself', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await onDisk('deploy/a.json', '{"a":1}');
      let first = await deployScan(at(1000));
      await feed(target, [first], past());
      let second = await deployScan(at(2000));
      await feed(target, [second], past());

      let [, deploy, ...rest] = await history();
      assert.deepEqual(rest, [], 'the second scan records no revision');
      assert.deepEqual(deploy.trailers.journalSeq, [`${first.seq}`]);
      assert.deepEqual(await state(), {
        cursorSeq: second.seq,
        head: deploy.id,
      });
    });

    test("a new realm's create-realm scan records an initial snapshot by its creator", async (assert) => {
      await onDisk('realm.json', '{"name":"A new realm"}');
      await onDisk('README.md', '# Hello');
      await onDisk('index.json', '{}');
      let target = recorder();
      let scan = await event({
        author: CREATOR,
        channel: 'system',
        intent: { kind: 'scan' },
        changes: [],
        occurredAt: at(0),
      });
      await feed(target, [scan], past());
      assert.deepEqual(
        await objectFiles(),
        { loose: 0, packs: 1, temporary: [] },
        'the snapshot is written as one pack',
      );
      let edit = await event({
        author: CREATOR,
        changes: [await put('README.md', '# Hello, world')],
        occurredAt: at(5000),
      });
      await feed(target, [edit], past());

      let [snapshot, second, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(snapshot), 'Initial snapshot');
      assert.strictEqual((await authorOf(snapshot.id)).name, CREATOR);
      assert.deepEqual(snapshot.changedPaths, [
        'README.md',
        'index.json',
        'realm.json',
      ]);
      assert.deepEqual(snapshot.trailers.journalSeq, [`${scan.seq}`]);
      assert.deepEqual(snapshot.trailers.channel, ['system']);
      assert.strictEqual(subjectOf(second), 'Update README.md');
      assert.strictEqual((await authorOf(second.id)).name, CREATOR);
    });

    test('a sweep by a recorder that has not loaded a realm with a HEAD writes loose objects', async (assert) => {
      await recordInitial(recorder());
      let before = await objectFiles();
      await onDisk('Author/fixed.json', '{"fixed":true}');
      // A fresh recorder, as the daily sweep of a quiet realm gets: its job
      // runs outside the queue, before the realm's HEAD is loaded.
      let target = recorder();
      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      target.tick(past());
      await target.settled();

      let [, swept, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(swept), 'Unattributed external changes');
      let after = await objectFiles();
      assert.strictEqual(after.packs, before.packs, 'no pack is written');
      assert.true(after.loose > before.loose, 'its objects are loose');
    });

    test("an initial snapshot's walk that fails after writing a file removes its pack", async (assert) => {
      // The walk reads the realm's top-level files before its directories.
      await onDisk('a.json', '{"a":1}');
      await onDisk('dir/b.json', '{"b":1}');
      await chmod(join(realmDir, 'dir', 'b.json'), 0o000);
      try {
        let target = recorder();
        await assert.rejects(
          target.runBackground({ ...sweepJob, kind: 'backfill' }),
          /EACCES/,
        );
        assert.deepEqual(await objectFiles(), {
          loose: 0,
          packs: 0,
          temporary: [],
        });
        assert.strictEqual(await readMain(gitDir), undefined);
      } finally {
        await chmod(join(realmDir, 'dir', 'b.json'), 0o644);
      }
    });

    test("an initial snapshot whose pack can't be finished is dropped and asks for a sweep, without stalling the realm", async (assert) => {
      await onDisk('a.json', '{"a":1}');
      let target = recorder();
      assert.strictEqual(
        await target.runBackground({ ...sweepJob, kind: 'backfill' }),
        'ran',
      );
      let [temporary] = (await objectFiles()).temporary;
      await rm(join(gitDir, 'objects', 'pack', temporary));
      target.tick(past());
      await target.settled();

      assert.deepEqual(fatals, []);
      assert.strictEqual(await readMain(gitDir), undefined);
      let [row] = await database.db.execute(
        `SELECT status FROM realm_history_state WHERE realm_id = $1`,
        { bind: [realm.id] },
      );
      assert.strictEqual(row.status, 'ok', 'the realm is not stalled');
      assert.notStrictEqual((await sweepTimes()).sweepRequestedAt, null);
      assert.deepEqual(await objectFiles(), {
        loose: 0,
        packs: 0,
        temporary: [],
      });
    });

    test('an initial snapshot whose pack fails to finish asks for a sweep only after the retry wait', async (assert) => {
      await onDisk('a.json', '{"a":1}');
      let target = recorder({
        before: async (step) => {
          if (step !== 'commit') {
            return;
          }
          // The trees and commit go into the pack; creating its index then
          // fails, since a file already has the index's temporary name.
          let [temporary] = (await objectFiles()).temporary;
          await writeFile(
            join(
              gitDir,
              'objects',
              'pack',
              temporary.replace('tmp_pack_', 'tmp_idx_'),
            ),
            '',
          );
        },
      });
      assert.strictEqual(
        await target.runBackground({ ...sweepJob, kind: 'backfill' }),
        'ran',
      );
      target.tick(past());
      await target.settled();

      assert.deepEqual(fatals, []);
      assert.strictEqual(await readMain(gitDir), undefined);
      let [row] = await database.db.execute(
        `SELECT status,
                sweep_requested_at > now() + interval '9 minutes' AS waits
         FROM realm_history_state WHERE realm_id = $1`,
        { bind: [realm.id] },
      );
      assert.strictEqual(row.status, 'ok', 'the realm is not stalled');
      assert.true(row.waits, 'the sweep asked for comes due after the wait');
      assert.false(
        // `isDue` reads only the realm's id.
        await sweepKind({ db: database.db }).isDue!({
          id: realm.id,
        } as RecordedRealm),
        'the sweep is not due before then',
      );
      assert.deepEqual(await objectFiles(), {
        loose: 0,
        packs: 0,
        temporary: [],
      });
    });

    test("a recorder stopped between an initial snapshot's walk and its commit removes the snapshot's pack", async (assert) => {
      await onDisk('a.json', '{"a":1}');
      let target = recorder();
      assert.strictEqual(
        await target.runBackground({ ...sweepJob, kind: 'backfill' }),
        'ran',
      );
      assert.strictEqual(
        (await objectFiles()).temporary.length,
        1,
        'the walk has written its unfinished pack',
      );
      await target.stop();
      assert.deepEqual(await objectFiles(), {
        loose: 0,
        packs: 0,
        temporary: [],
      });
      assert.strictEqual(await readMain(gitDir), undefined);
    });

    test("a scan whose initial snapshot another writer's HEAD overtakes walks the realm again, and removes the snapshot's pack", async (assert) => {
      await onDisk('realm.json', '{"name":"A new realm"}');
      await onDisk('index.json', '{}');
      let other: string | undefined;
      let target = recorder({
        before: async (step) => {
          if (step !== 'commit' || other) {
            return;
          }
          // Another writer's revision, of an empty tree, with no trailers.
          let env = {
            ...process.env,
            GIT_AUTHOR_NAME: 'boxel-system',
            GIT_AUTHOR_EMAIL: 'boxel-system',
            GIT_COMMITTER_NAME: 'realm-historian',
            GIT_COMMITTER_EMAIL: 'realm-historian',
          };
          let tree = execFileSync('git', [`--git-dir=${gitDir}`, 'mktree'], {
            input: '',
            env,
          })
            .toString()
            .trim();
          other = execFileSync(
            'git',
            [`--git-dir=${gitDir}`, 'commit-tree', tree, '-m', 'Other'],
            { env },
          )
            .toString()
            .trim();
          execFileSync('git', [
            `--git-dir=${gitDir}`,
            'update-ref',
            'refs/heads/main',
            other,
          ]);
        },
      });
      let scan = await event({
        author: CREATOR,
        channel: 'system',
        intent: { kind: 'scan' },
        changes: [],
        occurredAt: at(0),
      });
      await feed(target, [scan], past());
      await target.settled();

      let [first, second, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(first.id, other);
      assert.deepEqual(second.changedPaths, ['index.json', 'realm.json']);
      assert.deepEqual(second.trailers.journalSeq, [`${scan.seq}`]);
      assert.deepEqual(
        (await objectFiles()).temporary,
        [],
        "the overtaken snapshot's pack is removed",
      );
      assert.strictEqual(
        (await objectFiles()).packs,
        0,
        'the second walk, of a realm with a HEAD, writes loose objects',
      );
    });

    test('a realm with no HEAD whose first event is a write gets an initial snapshot by boxel-system first', async (assert) => {
      await onDisk('old.json', '{"old":true}');
      await onDisk(PATH, '{"v":"before recording"}');
      let target = recorder();
      let edit = await event({
        author: ALICE,
        changes: [await put(PATH, '{"v":"first edit"}')],
        occurredAt: at(0),
      });
      await feed(target, [edit], past());

      let [snapshot, revision, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(snapshot), 'Initial snapshot');
      assert.strictEqual((await authorOf(snapshot.id)).name, 'boxel-system');
      assert.deepEqual(
        snapshot.changedPaths,
        ['old.json'],
        "the write's path is left to its own revision",
      );
      assert.strictEqual(snapshot.trailers.journalSeq, undefined);
      assert.deepEqual(revision.changedPaths, [PATH]);
      assert.deepEqual(revision.trailers.journalSeq, [`${edit.seq}`]);
      assert.strictEqual(await show(revision.id, PATH), '{"v":"first edit"}');
    });

    test('a realm deletion on a realm with no HEAD takes no initial snapshot', async (assert) => {
      await onDisk('a.json', '{"a":1}');
      let target = recorder();
      let deletion = await event({
        author: ALICE,
        channel: 'system',
        intent: { kind: 'delete-realm' },
        changes: [],
        occurredAt: at(0),
      });
      await feed(target, [deletion], past());
      assert.strictEqual(await readMain(gitDir), undefined);
      assert.deepEqual(await state(), { cursorSeq: deletion.seq, head: null });
      assert.strictEqual((await sweepTimes()).sweepRequestedAt, null);
    });

    test('a backfill records an initial snapshot by boxel-system without moving the cursor', async (assert) => {
      await onDisk('a.json', '{"a":1}');
      await onDisk('dir/b.json', '{"b":1}');
      assert.true(await needsBackfill(database.db, realm.id));
      let target = recorder();
      assert.strictEqual(
        await target.runBackground({ ...sweepJob, kind: 'backfill' }),
        'ran',
      );
      target.tick(past());
      await target.settled();

      let [snapshot, ...rest] = await history();
      assert.deepEqual(rest, []);
      assert.strictEqual(subjectOf(snapshot), 'Initial snapshot');
      assert.strictEqual((await authorOf(snapshot.id)).name, 'boxel-system');
      assert.deepEqual(snapshot.changedPaths, ['a.json', 'dir/b.json']);
      assert.deepEqual(
        await objectFiles(),
        { loose: 0, packs: 1, temporary: [] },
        'the snapshot is written as one pack',
      );
      assert.strictEqual(
        /^in-pack: (\d+)$/m.exec(await git(gitDir, 'count-objects', '-v'))?.[1],
        '5',
        'the pack holds the two files, both trees and the commit',
      );
      assert.deepEqual(await state(), { cursorSeq: 0, head: snapshot.id });
      assert.deepEqual(Object.keys(await pathState()), [
        'a.json',
        'dir/b.json',
      ]);
      assert.false(
        await needsBackfill(database.db, realm.id),
        'a realm with a HEAD needs no backfill',
      );
    });

    test('a scan whose sweep fails is moved past without stalling the realm, and asks for a sweep', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await rm(realmDir, { recursive: true, force: true });
      let scan = await deployScan(at(1000));
      await feed(target, [scan], past());

      assert.strictEqual(target.state, 'running');
      assert.strictEqual(await statusOf(), 'ok');
      assert.strictEqual((await history()).length, 1);
      assert.strictEqual((await state()).cursorSeq, scan.seq);
      assert.notStrictEqual((await sweepTimes()).sweepRequestedAt, null);
      assert.deepEqual(fatals, []);
    });

    test('a job in the queue is skipped while a sweep waits to commit, so maintenance never prunes its objects', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await onDisk('fixed.json', '{}');
      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      let ran = 0;
      let maintenance = { kind: 'maintain', run: async () => void ran++ };
      assert.strictEqual(await target.runBackground(maintenance), 'skipped');

      target.tick(past());
      await target.settled();
      assert.strictEqual(
        subjectOf((await history())[1]),
        'Unattributed external changes',
      );
      assert.strictEqual(await target.runBackground(maintenance), 'ran');
      assert.strictEqual(ran, 1);
    });

    test('stopping a recorder whose walk waits for a slot another realm holds does not wait for that realm', async (assert) => {
      let walks = new Semaphore(1);
      let target = recorder({ walks });
      await recordInitial(target);
      let elsewhere = await walks.acquire();
      let sweeping = target.runBackground(sweepJob);
      await sleep(20);
      let stopped = false;
      let stopping = target.stop().then(() => (stopped = true));
      await waitUntil(() => stopped, { what: 'the recorder to stop' });
      await stopping;
      assert.strictEqual(await sweeping, 'unavailable');
      elsewhere();
    });

    test('a job outside the queue that fails stalls the realm when its kind says so', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await assert.rejects(
        target.runBackground({
          kind: 'failing',
          outsideQueue: true,
          stallOnFailure: true,
          run: async () => {
            throw new Error('the job failed');
          },
        }),
        /the job failed/,
      );
      assert.strictEqual(target.state, 'stalled');
      assert.strictEqual(await statusOf(), 'stalled');
      assert.strictEqual(target.idleSince(), undefined);
      assert.deepEqual(fatals, []);
    });

    test('stopping a recorder ends its walks and drops the sweeps waiting to commit', async (assert) => {
      let target = recorder();
      await recordInitial(target);
      await onDisk('fixed.json', '{}');
      assert.strictEqual(await target.runBackground(sweepJob), 'ran');
      assert.strictEqual(
        target.idleSince(),
        undefined,
        'a recorder with a sweep waiting is not idle',
      );
      let before = await state();
      await target.stop();
      target.tick(past());
      await target.settled();
      assert.deepEqual(await state(), before);
      assert.strictEqual((await history()).length, 1);
    });
  });
});

module('recording through the historian', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let historian: Historian | undefined;

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-historian-recording-'));
  });

  hooks.afterEach(async (assert) => {
    await historian?.stop();
    historian = undefined;
    for (let repo of await readdir(join(root, 'history')).catch(
      () => [] as string[],
    )) {
      assert.strictEqual(await fsck(join(root, 'history', repo)), '');
    }
    await rm(root, { recursive: true, force: true });
  });

  test('realms are recorded concurrently from their events', async (assert) => {
    let realmsRoot = join(root, 'realms');
    let historyRoot = join(root, 'history');
    let realms = await Promise.all(
      ['one', 'two'].map((name) =>
        insertRealm(database.db, {
          url: `http://localhost:4201/test-user/${name}/`,
          diskId: `test-user/${name}`,
        }),
      ),
    );
    let failures: unknown[] = [];
    historian = new Historian({
      db: database.another(),
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 50,
        expiryMs: 1000,
        holder: 'recording-test-task',
      },
      recording: {
        limits: { ...DEFAULT_GROUPING_LIMITS, quietPeriodMs: 100 },
        clockGraceMs: 0,
      },
    });
    historian.run().catch((error) => failures.push(error));
    for (let [index, target] of realms.entries()) {
      let directory = join(
        realmsRoot,
        'test-user',
        index === 0 ? 'one' : 'two',
      );
      await mkdir(directory, { recursive: true });
      let content = `{"realm":${index}}`;
      await writeFile(join(directory, 'card.json'), content);
      await appendEvent(database.db, target, {
        author: ALICE,
        changes: [
          {
            path: 'card.json',
            status: 'A',
            contentHash: computeContentHash(content),
            size: content.length,
          },
        ],
      });
    }
    let heads = async () =>
      (
        await database.db.execute(
          `SELECT head FROM realm_history_state WHERE head IS NOT NULL`,
        )
      ).length;
    await waitUntil(async () => (await heads()) === 2, {
      timeoutMs: 10_000,
      what: 'both realms to record a revision',
    });
    for (let [index, target] of realms.entries()) {
      let content = (
        await runGit(repoPath(historyRoot, target.id), [
          'show',
          `${MAIN_REF}:card.json`,
        ])
      ).toString();
      assert.strictEqual(content, `{"realm":${index}}`);
    }
    assert.deepEqual(failures, []);
  });

  test('a recorder dropped after idling is replaced by one that loads the realm afresh', async (assert) => {
    let realmsRoot = join(root, 'realms');
    let historyRoot = join(root, 'history');
    let target = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/idle/',
      diskId: 'test-user/idle',
    });
    let directory = join(realmsRoot, 'test-user', 'idle');
    await mkdir(directory, { recursive: true });
    let db = database.another();
    let failures: unknown[] = [];
    let created: Recorder[] = [];
    historian = new Historian({
      db,
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 50,
        expiryMs: 1000,
        holder: 'idle-test-task',
      },
      recording: { clockGraceMs: 0, idleAfterMs: 0 },
      recorderFor: (realm, beat) => {
        let recorder = new Recorder({
          db,
          realm,
          historyRoot,
          holder: 'idle-test-task',
          io: new Semaphore(1),
          onFatal: (error) => failures.push(error),
          beat,
          limits: { ...DEFAULT_GROUPING_LIMITS, quietPeriodMs: 100 },
        });
        created.push(recorder);
        return recorder;
      },
    });
    historian.run().catch((error) => failures.push(error));
    let write = async (content: string, status: ChangeStatus) => {
      await writeFile(join(directory, 'card.json'), content);
      await appendEvent(database.db, target, {
        author: ALICE,
        changes: [
          {
            path: 'card.json',
            status,
            contentHash: computeContentHash(content),
            size: content.length,
          },
        ],
      });
    };
    let gitDir = repoPath(historyRoot, target.id);
    // The repo doesn't exist until the realm's first event is handled.
    let revisions = async () => {
      let [row] = await database.db.execute(
        `SELECT head FROM realm_history_state WHERE realm_id = $1`,
        { bind: [target.id] },
      );
      return row.head
        ? (await readRevisions(gitDir, [row.head as string])).length
        : 0;
    };

    await write('{"v":1}', 'A');
    await waitUntil(async () => (await revisions()) === 1, {
      timeoutMs: 10_000,
      what: 'the first revision',
    });
    await waitUntil(() => created[0].state === 'stopped', {
      what: 'the idle recorder to be dropped',
    });
    await write('{"v":2}', 'M');
    await waitUntil(async () => (await revisions()) === 2, {
      timeoutMs: 10_000,
      what: 'the second revision',
    });

    assert.strictEqual(created.length, 2, 'a new recorder took over');
    assert.strictEqual(
      (await runGit(gitDir, ['show', `${MAIN_REF}:card.json`])).toString(),
      '{"v":2}',
    );
    assert.deepEqual(failures, []);
  });

  test('a transaction left open elsewhere keeps the clock from splitting a burst it holds partly unread', async (assert) => {
    let realmsRoot = join(root, 'realms');
    let historyRoot = join(root, 'history');
    let target = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/held/',
      diskId: 'test-user/held',
    });
    let directory = join(realmsRoot, 'test-user', 'held');
    await mkdir(directory, { recursive: true });
    let db = database.another();
    let failures: unknown[] = [];
    let ticks = 0;
    let quietPeriodMs = 500;
    historian = new Historian({
      db,
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 50,
        expiryMs: 1000,
        holder: 'held-test-task',
      },
      recording: { clockGraceMs: 0 },
      recorderFor: (realm, beat) => {
        let recorder = new Recorder({
          db,
          realm,
          historyRoot,
          holder: 'held-test-task',
          io: new Semaphore(1),
          onFatal: (error) => failures.push(error),
          beat,
          limits: { ...DEFAULT_GROUPING_LIMITS, quietPeriodMs },
        });
        let tick = recorder.tick.bind(recorder);
        recorder.tick = (at) => {
          ticks++;
          tick(at);
        };
        return recorder;
      },
    });
    historian.run().catch((error) => failures.push(error));
    let write = async (content: string, status: ChangeStatus) => {
      await writeFile(join(directory, 'card.json'), content);
      return appendEvent(database.db, target, {
        author: ALICE,
        changes: [
          {
            path: 'card.json',
            status,
            contentHash: computeContentHash(content),
            size: content.length,
          },
        ],
      });
    };
    let databaseNow = async () => {
      let [{ now }] = await database.db.execute(
        `SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
      );
      return Number(now);
    };
    let recorded = async () => {
      let [row] = await database.db.execute(
        `SELECT cursor_seq, head FROM realm_history_state WHERE realm_id = $1`,
        { bind: [target.id] },
      );
      return {
        cursorSeq: Number(row.cursor_seq),
        head: row.head as string | null,
      };
    };

    let first = await write('{"v":1}', 'A');
    // A transaction in another connection takes its id after the first
    // write's and stays open, so the second write commits above the horizon.
    let began!: (xid: bigint) => void;
    let begun = new Promise<bigint>((resolve) => (began = resolve));
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let holding = database.another().withTransaction(async (query) => {
      let [{ xid }] = await query(['SELECT pg_current_xact_id()::text AS xid']);
      began(BigInt(xid as string));
      await released;
    });
    let held = await begun;
    let second = await write('{"v":2}', 'M');
    assert.true(
      BigInt(first.xid) < held,
      'the open transaction began after the first write',
    );
    assert.true(
      held < BigInt(second.xid),
      'and holds the horizon below the second',
    );
    let deadline = Date.parse(first.occurredAt) + quietPeriodMs;
    assert.true(
      Date.parse(second.occurredAt) < deadline,
      "the second write lands within the first's quiet period",
    );

    // Tick past the first write's deadline: a tick whose database time was
    // read after it.
    await waitUntil(async () => (await databaseNow()) > deadline, {
      what: "the first write's quiet period to end",
    });
    let seen = ticks;
    await waitUntil(() => ticks >= seen + 2, {
      what: 'two more ticks',
    });
    assert.deepEqual(
      await recorded(),
      { cursorSeq: 0, head: null },
      'the group waits for the write it has yet to read',
    );

    release();
    await holding;
    await waitUntil(async () => (await recorded()).cursorSeq === second.seq, {
      timeoutMs: 10_000,
      what: 'both writes to be recorded',
    });
    let gitDir = repoPath(historyRoot, target.id);
    let revisions = await readRevisions(gitDir, [(await recorded()).head!]);
    assert.strictEqual(revisions.length, 1, 'the burst is one revision');
    assert.deepEqual(revisions[0].trailers.writeCount, ['2']);
    assert.strictEqual(
      (await runGit(gitDir, ['show', `${MAIN_REF}:card.json`])).toString(),
      '{"v":2}',
    );
    assert.deepEqual(failures, []);
  });

  // A realm whose repo is lost while the task runs: it is stalled by hand and
  // the task restarted, so the quiet realm has no recorder, and then
  // `scripts/restore.ts` points it at a backup taken after its first event.
  // With `loseNotification`, the task never hears the script's notification,
  // and a sweep the script asked for starts the realm's recorder first. Every
  // event must be recorded under its own author either way.
  async function restoreWhileRunning(
    assert: Assert,
    { loseNotification }: { loseNotification: boolean },
  ): Promise<void> {
    let realmsRoot = join(root, 'realms');
    let historyRoot = join(root, 'history');
    let target = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/restored/',
      diskId: 'test-user/restored',
    });
    let directory = join(realmsRoot, 'test-user', 'restored');
    await mkdir(directory, { recursive: true });
    let gitDir = repoPath(historyRoot, target.id);
    let failures: unknown[] = [];
    let polled = new Set<string>();
    let swept = false;
    setRealmHistorySink((record) => {
      if (record.kind === 'sample') {
        polled.add(record.holder);
      }
      if (
        record.kind === 'background' &&
        record.job === 'sweep' &&
        record.outcome === 'ran'
      ) {
        swept = true;
      }
    });
    let start = (holder: string, { sweeps = false } = {}) => {
      let db = database.another();
      if (loseNotification) {
        let subscribe = db.subscribe.bind(db);
        db.subscribe = (channel, handler, options) =>
          subscribe(
            channel,
            (notification) => {
              if (!notification.payload?.startsWith('restore:')) {
                handler(notification);
              }
            },
            options,
          );
      }
      let task = new Historian({
        db,
        historyRoot,
        realmsRoot,
        heartbeat: new Heartbeat(),
        pollMs: 50,
        lease: {
          shardCount: 1,
          taskCount: 1,
          renewMs: 50,
          expiryMs: 1000,
          holder,
        },
        recording: {
          // A sweep's revision waits out the maximum age after its walk,
          // long enough for a write to land meanwhile.
          limits: {
            ...DEFAULT_GROUPING_LIMITS,
            quietPeriodMs: 100,
            maxAgeMs: 3000,
          },
          clockGraceMs: 0,
        },
        ...(sweeps
          ? {
              background: {
                kinds: [
                  {
                    ...sweepKind({ db: database.db, pollEveryMs: 50 }),
                    retryAfterMs: 100,
                  },
                ],
              },
            }
          : {}),
        retention: false,
      });
      task.run().catch((error) => failures.push(error));
      return task;
    };
    let write = async (author: string, path: string, content: string) => {
      await writeFile(join(directory, path), content);
      return appendEvent(database.db, target, {
        author,
        changes: [
          {
            path,
            status: 'A',
            contentHash: computeContentHash(content),
            size: content.length,
          },
        ],
      });
    };
    let recordedThrough = async (seq: number) =>
      await waitUntil(
        async () => {
          let [row] = await database.db.execute(
            `SELECT cursor_seq::text AS cursor_seq FROM realm_history_state
             WHERE realm_id = $1`,
            { bind: [target.id] },
          );
          return Number(row.cursor_seq) === seq;
        },
        { timeoutMs: 10_000, what: `event ${seq} to be recorded` },
      );

    try {
      historian = start('before-the-loss');
      let first = await write(ALICE, 'a.json', '{"a":1}');
      await recordedThrough(first.seq);
      let backup = join(root, 'backup.git');
      await cp(gitDir, backup, { recursive: true });
      let second = await write(BOB, 'b.json', '{"b":1}');
      await recordedThrough(second.seq);
      let third = await write(ALICE, 'c.json', '{"c":1}');
      await recordedThrough(third.seq);

      await historian.stop();
      await rm(gitDir, { recursive: true, force: true });
      // Swept just now, so only the sweep the script asks for comes due.
      await database.db.execute(
        `UPDATE realm_history_state
         SET status = 'stalled', stalled_reason = 'repo lost',
             last_swept_at = now()
         WHERE realm_id = $1`,
        { bind: [target.id] },
      );
      historian = start('after-the-loss', { sweeps: loseNotification });
      await waitUntil(() => polled.has('after-the-loss'), {
        what: 'the restarted task to poll',
      });

      await cp(backup, gitDir, { recursive: true });
      if (loseNotification) {
        // An edit that bypassed the realm server, for the sweep to record.
        await writeFile(join(directory, 'e.json'), '{"e":1}');
      }
      let child = spawn(
        process.execPath,
        [RESTORE, target.url, `--historyRoot=${historyRoot}`],
        {
          env: { ...process.env, NODE_NO_WARNINGS: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let log = '';
      child.stdout.on('data', (chunk) => (log += chunk));
      child.stderr.on('data', (chunk) => (log += chunk));
      let code = await new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      assert.strictEqual(code, 0, `the script succeeds (log: ${log})`);
      assert.true(log.includes('events to record again: 2'), log);

      if (loseNotification) {
        // The sweep's walk is over and its revision waits: its recorder holds
        // the realm when the write lands.
        await waitUntil(() => swept, { what: 'the sweep to walk the realm' });
      }
      let fourth = await write(BOB, 'd.json', '{"d":1}');
      await recordedThrough(fourth.seq);
      if (loseNotification) {
        await waitUntil(
          async () =>
            (await git(gitDir, 'ls-tree', '--name-only', MAIN_REF))
              .split('\n')
              .includes('e.json'),
          { timeoutMs: 10_000, what: 'the sweep to record e.json' },
        );
      }

      let head = (await readMain(gitDir))!;
      let revisions = (await readRevisions(gitDir, [head])).reverse();
      let authors = (
        await git(gitDir, 'log', '--reverse', '--format=%an', head)
      )
        .trim()
        .split('\n');
      let described = revisions.map((revision, index) => ({
        author: authors[index],
        seqs: (revision.trailers.journalSeq ?? []).map(
          (value) => parseJournalSeq(value)?.last,
        ),
        paths: revision.changedPaths,
      }));
      assert.deepEqual(
        described
          .filter((revision) => revision.seqs.length > 0)
          .map(({ author, seqs }) => ({ author, seqs })),
        [
          { author: ALICE, seqs: [first.seq] },
          { author: BOB, seqs: [second.seq] },
          { author: ALICE, seqs: [third.seq] },
          { author: BOB, seqs: [fourth.seq] },
        ],
        'each event is recorded under its own author',
      );
      assert.deepEqual(
        described
          .filter((revision) => revision.seqs.length === 0)
          .map(({ paths }) => paths),
        loseNotification ? [['e.json']] : [],
        'only the edit no event covers is recorded without one',
      );
      assert.deepEqual(failures, []);
    } finally {
      setRealmHistorySink(undefined);
    }
  }

  test('a realm restored while the task runs records the events after its restored HEAD before a new write', async (assert) => {
    await restoreWhileRunning(assert, { loseNotification: false });
  });

  test("a realm restored while the task runs records the events after its restored HEAD even when the task misses the script's notification and a sweep starts its recorder", async (assert) => {
    await restoreWhileRunning(assert, { loseNotification: true });
  });
});
