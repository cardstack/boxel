import QUnit from 'qunit';
const { module, test } = QUnit;
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dbAdapterQuerier,
  REALM_CHANGE_EVENTS_CHANNEL,
  type ChangeEvent,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { Historian, type HistorianOptions } from '../src/historian.ts';
import { Heartbeat } from '../src/health.ts';
import { LeaseLostError, LeaseManager, shardOf } from '../src/lease.ts';
import type { BackgroundKind } from '../src/background.ts';
import { setRealmHistorySink } from '../src/telemetry.ts';
import {
  insertEvent,
  insertRealm,
  setupTestDatabase,
  sleep,
  waitUntil,
  type TestRealm,
} from './helpers.ts';

const RENEW_MS = 50;
// Long enough that a busy machine doesn't push a renewal past its deadline.
const EXPIRY_MS = 1000;
// Long enough that only a wakeup, not the timer, explains a prompt read.
const POLL_MS = 5000;

module('historian', (hooks) => {
  let database = setupTestDatabase(hooks);
  let historians: Historian[] = [];
  let managers: LeaseManager[] = [];
  let root: string;
  let recorded: ChangeEvent[];
  // The holders of the tasks whose first poll is over.
  let polled: Set<string>;

  hooks.beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'realm-historian-'));
    recorded = [];
    polled = new Set();
    // A task takes its first sample right after its first poll. The sink
    // replaces the log, so it prints the records too. A sample's horizon age
    // shows whether a transaction left open, in any database on the server,
    // was hiding events when the test began to insert them.
    setRealmHistorySink((record) => {
      console.log(JSON.stringify(record));
      if (record.kind === 'sample') {
        polled.add(record.holder);
      }
    });
  });

  hooks.afterEach(async () => {
    setRealmHistorySink(undefined);
    for (let historian of historians.splice(0)) {
      await historian.stop();
    }
    for (let manager of managers.splice(0)) {
      await manager.abandon();
    }
    await rm(root, { recursive: true, force: true });
  });

  function historian(
    holder: string,
    {
      shardCount = 1,
      taskCount = 1,
      db = database.another(),
      heartbeat = new Heartbeat(),
      record = async (event: ChangeEvent) => void recorded.push(event),
      background,
      // A first poll starts a retention run and doesn't wait for it. Its open
      // transaction would hide an event inserted meanwhile from the poll that
      // the event's wakeup brings.
      retention = false,
    }: {
      shardCount?: number;
      taskCount?: number;
      db?: PgAdapter;
      heartbeat?: Heartbeat;
      record?: (event: ChangeEvent, beat: () => void) => Promise<void>;
      background?: BackgroundKind[];
      retention?: HistorianOptions['retention'];
    } = {},
  ): Historian {
    let created = new Historian({
      db,
      historyRoot: join(root, holder, 'history'),
      realmsRoot: join(root, 'realms'),
      heartbeat,
      pollMs: POLL_MS,
      lease: {
        shardCount,
        taskCount,
        renewMs: RENEW_MS,
        expiryMs: EXPIRY_MS,
        holder,
      },
      recorderFor: (_realm, beat) => ({
        record: (event) => record(event, beat),
        runBackground: async (job) => {
          await job.run({
            gitDir: '',
            head: undefined,
            signal: new AbortController().signal,
            sweep: async () => {},
            recordUnattributed: async () => ({ outcome: 'unchanged' }),
          });
          return 'ran';
        },
      }),
      ...(background ? { background: { kinds: background } } : {}),
      retention,
    });
    historians.push(created);
    created.run().catch(() => {});
    return created;
  }

  // Waits for the task's first poll to end. The task holds its shards and has
  // its realms before that poll reads the journal, so an event inserted on
  // either of those signals can be read with no wakeup. After the poll the
  // task sleeps for `POLL_MS` unless something wakes it.
  async function firstPoll(holder: string): Promise<void> {
    await waitUntil(() => polled.has(holder), {
      what: `the first poll of ${holder}`,
    });
  }

  // One realm in each shard, indexed by shard.
  async function realmPerShard(shardCount: number): Promise<TestRealm[]> {
    let realms: TestRealm[] = [];
    for (let i = 0; realms.filter(Boolean).length < shardCount && i < 50; i++) {
      let realm = await insertRealm(database.db, {
        url: `http://localhost:4201/test-user/realm-${i}/`,
        diskId: `test-user/realm-${i}`,
      });
      realms[shardOf(realm.id, shardCount)] ??= realm;
    }
    return realms;
  }

  // Another task's lease manager, which takes the first free shard of two.
  async function otherHolder(shardCount: number): Promise<LeaseManager> {
    let other = new LeaseManager(database.another(), {
      shardCount,
      taskCount: 2,
      renewMs: RENEW_MS,
      expiryMs: EXPIRY_MS,
      holder: 'other',
    });
    managers.push(other);
    await other.start(() => {});
    return other;
  }

  // A recorder that holds the poll at `seq` until the returned `release`.
  function holdAt(seq: () => number) {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    return {
      get holding() {
        return holding;
      },
      release,
      record: async (event: ChangeEvent) => {
        recorded.push(event);
        if (event.seq === seq() && !holding) {
          holding = true;
          await released;
        }
      },
    };
  }

  // The journal's own wakeup: the realm's id on the channel.
  async function notify(realm: TestRealm) {
    await database.db.notify(REALM_CHANGE_EVENTS_CHANNEL, realm.id);
  }

  test('a wakeup naming a held realm reads its event at once', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/test-realm/',
    });
    historian('task');
    await firstPoll('task');
    let seq = await insertEvent(dbAdapterQuerier(database.db), realm);
    await sleep(200);
    assert.deepEqual(recorded, [], 'nothing is read before the wakeup');
    await notify(realm);
    await waitUntil(() => recorded.length === 1, {
      timeoutMs: 1000,
      what: 'the event to be read on the wakeup',
    });
    assert.strictEqual(recorded[0].seq, seq);
  });

  test('a realm enabled after startup is loaded for its first event', async (assert) => {
    let task = historian('task');
    await firstPoll('task');
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/late-realm/',
    });
    let seq = await insertEvent(dbAdapterQuerier(database.db), realm);
    await notify(realm);
    await waitUntil(() => recorded.length === 1, {
      timeoutMs: 1000,
      what: 'the late realm to be loaded and its event read',
    });
    assert.strictEqual(recorded[0].seq, seq);
    assert.true(task.realms.has(realm.id));
  });

  test('only the holder of shard 0 expires the journal', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/off-realm/',
      enabled: false,
    });
    let old = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    let seq = await insertEvent(dbAdapterQuerier(database.db), realm);
    await database.db.execute(
      `UPDATE realm_change_events SET occurred_at = $2::timestamptz
       WHERE seq = $1`,
      { bind: [seq, old] },
    );
    async function events() {
      return (await database.db.execute(`SELECT seq FROM realm_change_events`))
        .length;
    }

    let other = await otherHolder(2);
    assert.deepEqual(other.held, [0], 'the other task holds shard 0');
    let task = historian('task', {
      shardCount: 2,
      taskCount: 2,
      retention: {},
    });
    await firstPoll('task');
    await sleep(300);
    assert.strictEqual(await events(), 1, 'a task without shard 0 keeps it');

    await task.stop();
    await other.abandon();
    let holder = historian('holder', {
      shardCount: 2,
      taskCount: 1,
      retention: {},
    });
    await waitUntil(() => holder.held.includes(0), {
      what: 'shard 0',
      timeoutMs: 5000,
    });
    await waitUntil(async () => (await events()) === 0, {
      what: 'the expired event to be deleted',
    });
    assert.strictEqual(await events(), 0);
  });

  test("turning a realm's recording back on records its gap with no write to bring it in", async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/gap-realm/',
    });
    await database.db.execute(
      `UPDATE realm_history_state SET head = $2 WHERE realm_id = $1`,
      { bind: [realm.id, 'a'.repeat(40)] },
    );
    let reconciled: string[] = [];
    let task = historian('task', {
      background: [
        {
          name: 'reconcile',
          run: async (target) => void reconciled.push(target.id),
        },
      ],
    });
    await waitUntil(() => task.realms.has(realm.id), {
      what: 'the realm to load',
    });
    await sleep(200);
    assert.deepEqual(reconciled, [], 'no pass is due before the gap');

    // Loaded: the gap asks for a pass at once.
    await database.db.execute(
      `UPDATE realm_history_state SET enabled = false WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    await database.db.execute(
      `UPDATE realm_history_state SET enabled = true WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    await waitUntil(() => reconciled.length === 1, {
      timeoutMs: 1000,
      what: 'a reconcile pass for the gap',
    });

    // Not loaded: the gap loads it, with no event.
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/gap-realm-2/',
      enabled: false,
    });
    await database.db.execute(
      `UPDATE realm_history_state SET head = $2 WHERE realm_id = $1`,
      { bind: [other.id, 'b'.repeat(40)] },
    );
    await database.db.execute(
      `UPDATE realm_history_state SET enabled = true WHERE realm_id = $1`,
      { bind: [other.id] },
    );
    await waitUntil(() => task.realms.has(other.id), {
      timeoutMs: 1000,
      what: 'the realm turned back on to load',
    });
    assert.deepEqual(recorded, [], 'no event brought either realm in');
  });

  test("a wakeup for another task's shard is ignored", async (assert) => {
    let shardCount = 2;
    let [second, first] = await realmPerShard(shardCount);
    // Another holder takes the first free shard before the task starts; the
    // task, whose share is both shards, holds the other and keeps trying for
    // the first.
    let other = await otherHolder(shardCount);
    let task = historian('task', { shardCount, taskCount: 1 });
    await firstPoll('task');
    assert.deepEqual(other.held, [0]);
    assert.deepEqual(task.held, [1]);

    let querier = dbAdapterQuerier(database.db);
    let mine = await insertEvent(querier, first, 'mine.json');
    let theirs = await insertEvent(querier, second, 'theirs.json');
    await notify(second);
    await sleep(300);
    assert.deepEqual(
      recorded,
      [],
      "the other shard's wakeup doesn't wake the task",
    );
    await notify(first);
    await waitUntil(() => recorded.length === 1, {
      timeoutMs: 1000,
      what: 'the task to read its own realm',
    });
    assert.strictEqual(recorded[0].seq, mine);

    // The other holder goes away; the task gains shard 1 and reads the
    // event it passed over.
    await other.abandon();
    await waitUntil(() => task.held.length === 2, {
      what: 'the task to gain the second shard',
    });
    // The position moves back to the gained realm's cursor, so the task's
    // own event is read again on the way; its recorder is the one that
    // ignores it.
    await waitUntil(() => recorded.some((event) => event.seq === theirs), {
      timeoutMs: 2000,
      what: "the gained shard's event to be read",
    });
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [mine, mine, theirs],
    );
  });

  test("a shard gained during a poll brings its realm's earlier events first", async (assert) => {
    let shardCount = 2;
    let [theirs, mine] = await realmPerShard(shardCount);
    let querier = dbAdapterQuerier(database.db);
    let before = await insertEvent(querier, theirs, 'before.json');
    let own = await insertEvent(querier, mine, 'own.json');
    let after = await insertEvent(querier, theirs, 'after.json');
    let other = await otherHolder(shardCount);
    // The poll is held at the task's own event until the task has gained the
    // other shard, so the gain falls between the other realm's two events.
    let recorder = holdAt(() => own);
    let task = historian('task', { shardCount, record: recorder.record });
    await waitUntil(() => recorder.holding, { what: 'the poll to be held' });
    assert.deepEqual(task.held, [1]);
    await other.abandon();
    await waitUntil(() => task.held.length === 2, {
      what: 'the task to gain the other shard',
    });
    recorder.release();
    await waitUntil(() => recorded.some((event) => event.seq === after), {
      timeoutMs: 2000,
      what: "the gained realm's later event",
    });
    assert.deepEqual(
      recorded
        .filter((event) => event.realmId === theirs.id)
        .map((event) => event.seq),
      [before, after],
      "the gained realm's event from before the gain is handed over, ahead of its later one",
    );
  });

  test('a wakeup that comes during a poll is kept', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/test-realm/',
    });
    let querier = dbAdapterQuerier(database.db);
    let first = await insertEvent(querier, realm, 'first.json');
    let recorder = holdAt(() => first);
    historian('task', { record: recorder.record });
    await waitUntil(() => recorder.holding, { what: 'the poll to be held' });
    let second = await insertEvent(querier, realm, 'second.json');
    await notify(realm);
    // Time for the wakeup to arrive while the poll is still held.
    await sleep(100);
    recorder.release();
    await waitUntil(() => recorded.some((event) => event.seq === second), {
      timeoutMs: 1000,
      what: 'the second event to be read on the wakeup',
    });
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [first, second],
    );
  });

  test("a backlog for a realm that isn't recorded costs one load of the realms", async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/test-realm/',
    });
    let db = database.another();
    let loads = 0;
    let execute = db.execute.bind(db);
    db.execute = (sql, options) => {
      if (sql.includes('FROM realm_history_state state')) {
        loads++;
      }
      return execute(sql, options);
    };
    historian('task', { db });
    // The first sample reads the same table, so it too is over before the
    // loads are counted.
    await firstPoll('task');
    let loadsAtStart = loads;
    // Events for a realm whose recording is off, as a realm disabled before
    // its events were read leaves them.
    let off = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/off-realm/',
      diskId: 'test-user/off-realm',
      enabled: false,
    });
    let querier = dbAdapterQuerier(database.db);
    for (let i = 0; i < 5; i++) {
      await insertEvent(querier, off, `${i}.json`);
    }
    let last = await insertEvent(querier, realm, 'last.json');
    await notify(realm);
    await waitUntil(() => recorded.some((event) => event.seq === last), {
      timeoutMs: 1000,
      what: "the recorded realm's event after the backlog",
    });
    assert.strictEqual(
      loads - loadsAtStart,
      1,
      'the first of the five events loads the realms, and that load covers the rest',
    );
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [last],
    );
  });

  test('a realm load and a recorder reporting progress beat the heartbeat', async (assert) => {
    let now = 1_000_000;
    let heartbeat = new Heartbeat(() => now);
    let db = database.another();
    let execute = db.execute.bind(db);
    // Once the task is running, each load of the realms takes a minute.
    let slowLoads = false;
    db.execute = async (sql, options) => {
      let rows = await execute(sql, options);
      if (slowLoads && sql.includes('FROM realm_history_state state')) {
        now += 60_000;
      }
      return rows;
    };
    let ages: number[] = [];
    historian('task', {
      db,
      heartbeat,
      record: async (_event, beat) => {
        ages.push(heartbeat.ageMs());
        // A step of recording that takes a minute.
        now += 60_000;
        beat();
        ages.push(heartbeat.ageMs());
      },
    });
    await firstPoll('task');
    slowLoads = true;
    // A realm enabled after startup is loaded for its first event, between
    // the poll's beat for that event and the recorder.
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/late-realm/',
    });
    await insertEvent(dbAdapterQuerier(database.db), realm);
    await notify(realm);
    await waitUntil(() => ages.length === 2, {
      timeoutMs: 1000,
      what: 'the event to be recorded',
    });
    assert.deepEqual(
      ages,
      [0, 0],
      'the load beat after its query, and the recorder beat after its step',
    );
  });

  test('a stop ends a poll between events and releases the lease', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/test-realm/',
    });
    let seen = 0;
    let task = new Historian({
      db: database.another(),
      historyRoot: join(root, 'history'),
      realmsRoot: join(root, 'realms'),
      heartbeat: new Heartbeat(),
      pollMs: POLL_MS,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: RENEW_MS,
        expiryMs: EXPIRY_MS,
        holder: 'task',
      },
      recorderFor: () => ({
        record: async () => {
          seen++;
          if (seen === 2) {
            void task.stop();
          }
          await sleep(20);
        },
      }),
    });
    historians.push(task);
    let querier = dbAdapterQuerier(database.db);
    for (let i = 0; i < 10; i++) {
      await insertEvent(querier, realm, `${i}.json`);
    }
    await task.run();
    assert.strictEqual(seen, 2, 'the poll ended after the event in progress');
    let leases = await database.db.execute(
      `SELECT holder FROM realm_historian_leases`,
    );
    assert.deepEqual(leases, [], 'the lease was released');
  });

  test('an unsubscribe that fails neither keeps the lease nor hides the failure', async (assert) => {
    let db = database.another();
    let subscribe = db.subscribe.bind(db);
    db.subscribe = async (channel, handler, options) => {
      let subscription = await subscribe(channel, handler, options);
      return {
        async unsubscribe() {
          await subscription.unsubscribe();
          throw new Error('the listening connection is gone');
        },
      };
    };
    let task = historian('task', { shardCount: 2, db });
    await waitUntil(() => task.held.length === 2, { what: 'both shards' });
    await database.db.execute(
      `UPDATE realm_historian_leases
       SET holder = 'intruder', expires_at = now() + interval '1 hour'
       WHERE shard = '0'`,
    );
    await assert.rejects(
      task.run(),
      LeaseLostError,
      'run() reports the lost lease',
    );
    let leases = await database.db.execute(
      `SELECT shard, holder FROM realm_historian_leases ORDER BY shard`,
    );
    assert.deepEqual(
      leases,
      [{ shard: '0', holder: 'intruder' }],
      "the shard still the task's was released",
    );
  });
});
