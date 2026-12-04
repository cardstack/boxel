import QUnit from 'qunit';
const { module, test } = QUnit;
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeContentHash,
  logger,
  param,
  type ChangeEvent,
} from '@cardstack/runtime-common';
import { Historian, type HistorianOptions } from '../src/historian.ts';
import { Heartbeat } from '../src/health.ts';
import { LeaseManager, shardOf } from '../src/lease.ts';
import { Recorder } from '../src/recorder.ts';
import { Semaphore } from '../src/semaphore.ts';
import { DEFAULT_GROUPING_LIMITS } from '../src/grouper.ts';
import { initRepo, repoPath } from '../src/repo-format.ts';
import {
  appendEvent,
  appendEventOn,
  insertRealm,
  setupTestDatabase,
  sleep,
  waitUntil,
  type TestRealm,
} from './helpers.ts';

const HOLDER = 'deletion-test-task';

// A realm with its directory under `realms/test-user/<name>`.
type NamedRealm = TestRealm & { name: string };
const ALICE = '@alice:localhost';

module('deletion', (hooks) => {
  let database = setupTestDatabase(hooks);
  let root: string;
  let realmsRoot: string;
  let historyRoot: string;
  let historian: Historian | undefined;
  let managers: LeaseManager[];
  let failures: unknown[];

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-historian-deletion-'));
    realmsRoot = join(root, 'realms');
    historyRoot = join(root, 'history');
    managers = [];
    failures = [];
  });

  hooks.afterEach(async () => {
    await historian?.stop();
    historian = undefined;
    for (let manager of managers) {
      await manager.abandon();
    }
    await rm(root, { recursive: true, force: true });
  });

  function start(
    options: Partial<Pick<HistorianOptions, 'recorderFor' | 'recording'>> & {
      shardCount?: number;
      taskCount?: number;
    } = {},
  ): Historian {
    let { shardCount = 1, taskCount = 1, ...rest } = options;
    historian = new Historian({
      db: database.another(),
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount,
        taskCount,
        renewMs: 50,
        expiryMs: 1000,
        holder: HOLDER,
      },
      recording: {
        limits: { ...DEFAULT_GROUPING_LIMITS, quietPeriodMs: 100 },
        clockGraceMs: 0,
      },
      ...rest,
    });
    historian.run().catch((error) => failures.push(error));
    return historian;
  }

  async function realm(name: string): Promise<NamedRealm> {
    let created = await insertRealm(database.db, {
      url: `http://localhost:4201/test-user/${name}/`,
      diskId: `test-user/${name}`,
    });
    await mkdir(join(realmsRoot, 'test-user', name), { recursive: true });
    return { ...created, name };
  }

  // What the delete handler does: the realm's `delete-realm` event and the
  // deletion of its registry row, on one transaction. `event: false` deletes
  // the row as a migration or a test harness does, with no event.
  async function deleteRealm(
    target: TestRealm,
    { event = true }: { event?: boolean } = {},
  ): Promise<void> {
    await database.db.withTransaction(async (query) => {
      if (event) {
        await appendEventOn(query, target, {
          author: ALICE,
          channel: 'system',
          intent: { kind: 'delete-realm' },
          changes: [],
        });
      }
      await query(['DELETE FROM realm_registry WHERE id =', param(target.id)]);
    });
  }

  async function write(target: NamedRealm, content: string) {
    await writeFile(
      join(realmsRoot, 'test-user', target.name, 'card.json'),
      content,
    );
    return await appendEvent(database.db, target, {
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

  // A realm's history as recording leaves it: a repo, a HEAD and a path's
  // state.
  async function giveHistory(target: TestRealm): Promise<void> {
    await initRepo(repoPath(historyRoot, target.id));
    await database.db.execute(
      `UPDATE realm_history_state SET head = $2 WHERE realm_id = $1`,
      { bind: [target.id, 'a'.repeat(40)] },
    );
    await database.db.execute(
      `INSERT INTO realm_history_path_state
         (realm_id, path, content_hash, size, object_id)
       VALUES ($1, 'card.json', 'hash', 1, $2)`,
      { bind: [target.id, 'b'.repeat(40)] },
    );
  }

  async function history(target: TestRealm) {
    let [state] = await database.db.execute(
      `SELECT count(*)::int AS count FROM realm_history_state WHERE realm_id = $1`,
      { bind: [target.id] },
    );
    let [paths] = await database.db.execute(
      `SELECT count(*)::int AS count FROM realm_history_path_state
       WHERE realm_id = $1`,
      { bind: [target.id] },
    );
    return {
      repo: await exists(repoPath(historyRoot, target.id)),
      state: Number(state.count),
      paths: Number(paths.count),
    };
  }

  async function waitForRemoval(target: TestRealm): Promise<void> {
    await waitUntil(
      async () => {
        let { repo, state, paths } = await history(target);
        return !repo && state === 0 && paths === 0;
      },
      { timeoutMs: 10_000, what: `the history of ${target.url} to go` },
    );
  }

  // A recorder that keeps the events it is handed, without git.
  function keepEvents(recorded: ChangeEvent[]) {
    return () => ({
      record: async (event: ChangeEvent) => void recorded.push(event),
    });
  }

  test("deleting a recording realm removes its repo and both tables' rows", async (assert) => {
    let target = await realm('deleted');
    start();
    await write(target, '{"version":1}');
    await waitUntil(
      async () => {
        let [state] = await database.db.execute(
          `SELECT head, (SELECT count(*)::int FROM realm_history_path_state
                         WHERE realm_id = $1) AS paths
           FROM realm_history_state WHERE realm_id = $1`,
          { bind: [target.id] },
        );
        return state.head !== null && Number(state.paths) > 0;
      },
      { timeoutMs: 10_000, what: 'the realm to record a revision' },
    );
    assert.true(
      (await history(target)).repo,
      'the realm has a repo before its deletion',
    );

    await deleteRealm(target);
    await waitForRemoval(target);

    // Several turns of the loop, none of which starts a recorder that would
    // make the repo again.
    await sleep(300);
    assert.deepEqual(await history(target), {
      repo: false,
      state: 0,
      paths: 0,
    });
    assert.false(historian!.realms.has(target.id), 'the realm is forgotten');
    assert.deepEqual(failures, []);
  });

  test('a group still open when the realm is deleted is dropped, not committed', async (assert) => {
    let target = await realm('open-group');
    let commits = 0;
    let handed: ChangeEvent[] = [];
    let db = database.another();
    // A recorder whose groups can't close for a minute, and which reports
    // each event it has taken.
    class Holding extends Recorder {
      async record(event: ChangeEvent): Promise<void> {
        await super.record(event);
        handed.push(event);
      }
    }
    start({
      recorderFor: (loaded, beat) =>
        new Holding({
          db,
          realm: loaded,
          historyRoot,
          holder: HOLDER,
          io: new Semaphore(1),
          onFatal: (error) => failures.push(error),
          beat,
          onCommits: (count) => (commits += count),
          limits: {
            ...DEFAULT_GROUPING_LIMITS,
            quietPeriodMs: 60_000,
            maxAgeMs: 120_000,
          },
        }),
    });
    await waitUntil(() => historian!.realms.has(target.id), {
      what: 'the realm to load',
    });
    let written = await write(target, '{"version":1}');
    await waitUntil(() => handed.some((event) => event.seq === written.seq), {
      what: 'the write to reach the recorder',
    });

    await deleteRealm(target);
    await waitForRemoval(target);

    assert.strictEqual(commits, 0, 'no revision was committed for its group');
    assert.deepEqual(failures, []);
  });

  test("a stalled realm's deletion still removes its history", async (assert) => {
    let target = await realm('stalled');
    await giveHistory(target);
    await database.db.execute(
      `UPDATE realm_history_state SET status = 'stalled', stalled_reason = 'test'
       WHERE realm_id = $1`,
      { bind: [target.id] },
    );
    start();
    await waitUntil(() => historian!.realms.has(target.id), {
      what: 'the realm to load',
    });

    await deleteRealm(target);
    await waitForRemoval(target);
    assert.deepEqual(failures, []);
  });

  test('a deleted realm whose event the task never read is removed when it loads the realms', async (assert) => {
    let target = await realm('deleted-while-down');
    await giveHistory(target);
    // Deleted before the task starts. With no realm to record, the task
    // starts reading at the horizon, past the realm's event.
    await deleteRealm(target);

    start();
    await waitForRemoval(target);
    assert.deepEqual(failures, []);
  });

  test('a realm whose registry row is gone with no delete-realm event keeps its history', async (assert) => {
    let orphan = await realm('orphan');
    await giveHistory(orphan);
    await deleteRealm(orphan, { event: false });
    let deleted = await realm('deleted');
    await giveHistory(deleted);
    await deleteRealm(deleted);

    start();
    await waitForRemoval(deleted);
    // The stop waits for the load that removed the other realm's history to
    // finish.
    await historian!.stop();

    assert.deepEqual(await history(orphan), { repo: true, state: 1, paths: 1 });
    assert.deepEqual(failures, []);
  });

  test('the realms whose history is kept are logged again only when they change', async (assert) => {
    let errors: string[] = [];
    let historianLog = logger('realm-historian');
    let original = historianLog.error;
    historianLog.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    try {
      let kept = () =>
        errors.filter((line) =>
          line.includes(
            'neither a realm_registry row nor a delete-realm event',
          ),
        );
      let orphan = await realm('orphan');
      await giveHistory(orphan);
      await deleteRealm(orphan, { event: false });
      let recorded: ChangeEvent[] = [];
      // An event reaches its recorder only once the load it started is done.
      let loadedFor = (target: TestRealm, seq: ChangeEvent['seq']) =>
        waitUntil(
          () =>
            recorded.some(
              (event) => event.realmId === target.id && event.seq === seq,
            ),
          { what: `${target.url}'s event to be read` },
        );
      start({ recorderFor: keepEvents(recorded) });
      await waitUntil(() => kept().length === 1, {
        what: 'the kept history to be logged',
      });

      // A realm's first event loads the realms again, which finds the same
      // kept history.
      let created = await realm('created');
      await loadedFor(created, (await write(created, '{}')).seq);
      assert.strictEqual(kept().length, 1, 'the same list is not logged again');

      let another = await realm('another-orphan');
      await giveHistory(another);
      await deleteRealm(another, { event: false });
      let next = await realm('next');
      await loadedFor(next, (await write(next, '{}')).seq);
      assert.strictEqual(kept().length, 2, 'a changed list is logged');
      assert.true(
        kept()[1].includes(orphan.id),
        'the log names the realm logged before',
      );
      assert.true(
        kept()[1].includes(another.id),
        'the log names the realm added since',
      );
      assert.deepEqual(failures, []);
    } finally {
      historianLog.error = original;
    }
  });

  test('a delete-realm event whose realm is still registered removes nothing', async (assert) => {
    let target = await realm('still-registered');
    await giveHistory(target);
    let after = await realm('after');
    let recorded: ChangeEvent[] = [];
    start({ recorderFor: keepEvents(recorded) });
    await waitUntil(() => historian!.realms.has(target.id), {
      what: 'the realm to load',
    });

    await appendEvent(database.db, target, {
      author: ALICE,
      channel: 'system',
      intent: { kind: 'delete-realm' },
      changes: [],
    });
    let next = await write(after, '{}');
    await waitUntil(() => recorded.some((event) => event.seq === next.seq), {
      what: 'the event after the deletion to be read',
    });

    assert.deepEqual(await history(target), { repo: true, state: 1, paths: 1 });
    assert.true(historian!.realms.has(target.id), 'the realm is still loaded');
    assert.deepEqual(failures, []);
  });

  test("a deletion in another task's shard is left to that task", async (assert) => {
    let shardCount = 2;
    // One realm in each shard.
    let realms: NamedRealm[] = [];
    for (let i = 0; realms.filter(Boolean).length < shardCount && i < 50; i++) {
      let created = await realm(`realm-${i}`);
      realms[shardOf(created.id, shardCount)] ??= created;
    }
    // The other task takes the first free shard, so this one gets shard 1.
    let other = new LeaseManager(database.another(), {
      shardCount,
      taskCount: 2,
      renewMs: 50,
      expiryMs: 1000,
      holder: 'other',
    });
    managers.push(other);
    await other.start(() => {});
    assert.deepEqual(other.held, [0]);
    let [theirs, ours] = realms;
    await giveHistory(theirs);

    let recorded: ChangeEvent[] = [];
    start({ shardCount, taskCount: 2, recorderFor: keepEvents(recorded) });
    await waitUntil(() => historian!.held.length === 1, {
      what: 'the task to take shard 1',
    });

    await deleteRealm(theirs);
    let next = await write(ours, '{"after":"deletion"}');
    await waitUntil(() => recorded.some((event) => event.seq === next.seq), {
      what: 'the event after the deletion to be read',
    });

    assert.deepEqual(await history(theirs), { repo: true, state: 1, paths: 1 });
    assert.deepEqual(failures, []);
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
