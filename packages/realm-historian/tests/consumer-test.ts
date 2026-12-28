import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  dbAdapterQuerier,
  param,
  type ChangeEvent,
  type Querier,
} from '@cardstack/runtime-common';
import {
  Consumer,
  JOURNAL_START,
  type ReadPosition,
  comparePositions,
  currentHorizon,
  positionOfCursors,
} from '../src/consumer.ts';
import { cursorsOf, loadRecordedRealms } from '../src/realms.ts';
import {
  insertEvent,
  insertEventAt,
  insertRealm,
  setCursor,
  setupTestDatabase,
  type TestRealm,
} from './helpers.ts';

module('consumer', (hooks) => {
  let database = setupTestDatabase(hooks);
  let realm: TestRealm;
  let recorded: ChangeEvent[];
  let consumer: Consumer;

  hooks.beforeEach(async () => {
    realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/test-realm/',
    });
    recorded = [];
    consumer = new Consumer(
      {
        db: database.db,
        recorderFor: ({ realmId }) =>
          realmId === realm.id
            ? { record: async (event) => void recorded.push(event) }
            : undefined,
      },
      JOURNAL_START,
    );
  });

  // The database teardown waits for every open connection, so a transaction
  // that a failed test left open would hang it. This hook runs first.
  let openTransactions: (() => Promise<void>)[] = [];
  hooks.afterEach(async () => {
    await Promise.allSettled(
      openTransactions.splice(0).map((commit) => commit()),
    );
  });

  function querier(): Querier {
    return dbAdapterQuerier(database.db);
  }

  // Runs `fn` on a transaction and resolves once `fn` has finished, with the
  // transaction still open. It stays open until the returned `commit` is
  // called, which resolves once the transaction has committed.
  async function openTransaction(fn: (tx: Querier) => Promise<void>) {
    let other = database.another();
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let ran!: () => void;
    let running = new Promise<void>((resolve) => (ran = resolve));
    let done = other.withTransaction(async (tx) => {
      await fn(tx);
      ran();
      await released;
    });
    let commit = async () => {
      release();
      await done;
    };
    openTransactions.push(commit);
    // `done` settles first only when `fn` fails.
    await Promise.race([running, done]);
    return { commit };
  }

  test('an event in an open transaction holds back a later committed one', async (assert) => {
    let firstSeq!: number;
    let open = await openTransaction(async (tx) => {
      firstSeq = await insertEvent(tx, realm, 'first.json');
    });
    let secondSeq = await insertEvent(querier(), realm, 'second.json');
    assert.true(secondSeq > firstSeq, 'the later event has the higher seq');

    assert.strictEqual(
      await consumer.poll(),
      0,
      'nothing is read while the earlier transaction is open',
    );
    assert.deepEqual(consumer.position, JOURNAL_START);

    await open.commit();
    assert.strictEqual(await consumer.poll(), 2);
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [firstSeq, secondSeq],
      'both events arrive, in seq order',
    );
    assert.strictEqual(consumer.position.seq, secondSeq);
    assert.deepEqual(recorded[0].changes, [
      { path: 'first.json', status: 'M' },
    ]);
    assert.strictEqual(recorded[0].realmURL, realm.url);
    assert.strictEqual(recorded[0].author, '@test-user:localhost');
    assert.strictEqual(recorded[0].channel, 'api');
  });

  test('an older transaction that takes the later seq is still read', async (assert) => {
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/other-user/other-realm/',
      diskId: 'other-user/other-realm',
    });
    let all: ChangeEvent[] = [];
    consumer = new Consumer(
      {
        db: database.db,
        recorderFor: () => ({ record: async (event) => void all.push(event) }),
      },
      JOURNAL_START,
    );
    // The older transaction takes its xid with a write of its own, then the
    // newer one inserts its event first, so the lower seq belongs to the
    // newer xid.
    let olderSeq!: number;
    let newer!: Awaited<ReturnType<typeof openTransaction>>;
    let older = await openTransaction(async (tx) => {
      await tx([`SELECT pg_current_xact_id()`]);
      let newerSeq!: number;
      newer = await openTransaction(async (newerTx) => {
        newerSeq = await insertEvent(newerTx, other, 'newer.json');
      });
      olderSeq = await insertEvent(tx, realm, 'older.json');
      assert.true(olderSeq > newerSeq, 'the older xid got the later seq');
    });
    // The older transaction commits first; the newer one stays open.
    await older.commit();

    assert.strictEqual(
      await consumer.poll(),
      1,
      'the committed older transaction is read while the newer one is open',
    );
    assert.strictEqual(all[0].changes[0].path, 'older.json');
    assert.strictEqual(
      consumer.position.seq,
      olderSeq,
      'the position is past the lower seq that is still in flight',
    );
    await newer.commit();
    assert.strictEqual(
      await consumer.poll(),
      1,
      'the newer transaction, with the lower seq, is read once it commits',
    );
    assert.deepEqual(
      all.map((event) => event.changes[0].path),
      ['older.json', 'newer.json'],
      'both events arrive, in transaction order',
    );
  });

  test("one realm's overlapping writes arrive in (xid, seq) order, and a restart resumes from the pair", async (assert) => {
    // Two writes to different files of one realm overlap; the older
    // transaction takes its xid first and its seq last.
    let olderAt!: ReadPosition;
    let newerAt!: ReadPosition;
    let newer!: Awaited<ReturnType<typeof openTransaction>>;
    let older = await openTransaction(async (tx) => {
      await tx([`SELECT pg_current_xact_id()`]);
      newer = await openTransaction(async (newerTx) => {
        newerAt = await insertEventAt(newerTx, realm, 'b.json');
      });
      olderAt = await insertEventAt(tx, realm, 'a.json');
    });
    await older.commit();
    assert.true(olderAt.seq > newerAt.seq, 'the older xid got the later seq');
    assert.true(
      comparePositions(olderAt, newerAt) < 0,
      'and the lower position',
    );

    assert.strictEqual(await consumer.poll(), 1, 'the older write is read');
    assert.deepEqual(
      recorded.map((event) => event.changes[0].path),
      ['a.json'],
    );
    assert.deepEqual(consumer.position, olderAt);

    // The recorder sets the cursor to the pair it recorded, and the task
    // restarts from it after the newer write commits.
    await setCursor(database.db, realm, olderAt);
    await newer.commit();
    let realms = await loadRecordedRealms({
      db: database.db,
      realmsRoot: '/realms',
      shardCount: 1,
      holds: () => true,
    });
    assert.deepEqual(realms.get(realm.id)!.cursor, olderAt);
    let restarted = new Consumer(
      {
        db: database.db,
        recorderFor: () => ({
          record: async (event) => void recorded.push(event),
        }),
      },
      positionOfCursors(cursorsOf(realms.values())),
    );
    assert.strictEqual(
      await restarted.poll(),
      1,
      'the newer write, with the lower seq, is read after the restart',
    );
    assert.deepEqual(
      recorded.map((event) => event.changes[0].path),
      ['a.json', 'b.json'],
      'the realm gets its events in (xid, seq) order',
    );
    assert.deepEqual(restarted.position, newerAt);
  });

  test('events are read in xid order where the text order differs', async (assert) => {
    // Both xids are below any transaction the database has open, and "10"
    // sorts before "9" as text.
    let seqs: number[] = [];
    for (let xid of ['10', '9']) {
      let [{ seq }] = await querier()([
        `INSERT INTO realm_change_events
           (realm_id, realm_url, author, channel, changes, xid)
         VALUES (`,
        param(realm.id),
        ', ',
        param(realm.url),
        `, '@test-user:localhost', 'api', '[]'::jsonb, `,
        param(xid),
        `::xid8) RETURNING seq::text`,
      ]);
      seqs.push(Number(seq));
    }
    assert.strictEqual(await consumer.poll(), 2);
    assert.deepEqual(
      recorded.map(({ xid, seq }) => ({ xid, seq })),
      [
        { xid: '9', seq: seqs[1] },
        { xid: '10', seq: seqs[0] },
      ],
    );
  });

  test("events for a realm the task doesn't record are passed over", async (assert) => {
    let otherRealm = await insertRealm(database.db, {
      url: 'http://localhost:4201/other-user/other-realm/',
      diskId: 'other-user/other-realm',
    });
    await insertEvent(querier(), otherRealm);
    let mine = await insertEvent(querier(), realm);
    assert.strictEqual(await consumer.poll(), 2, 'both events are read');
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [mine],
      'only the recorded realm gets its event',
    );
    assert.strictEqual(consumer.position.seq, mine);
  });

  test('a full batch is followed by another query at once', async (assert) => {
    consumer = new Consumer(
      {
        db: database.db,
        batchSize: 2,
        recorderFor: () => ({
          record: async (event) => void recorded.push(event),
        }),
      },
      JOURNAL_START,
    );
    for (let i = 0; i < 5; i++) {
      await insertEvent(querier(), realm, `${i}.json`);
    }
    assert.strictEqual(await consumer.poll(), 5);
    assert.strictEqual(recorded.length, 5);
  });

  test('a poll stops between events when told to', async (assert) => {
    for (let i = 0; i < 5; i++) {
      await insertEvent(querier(), realm, `${i}.json`);
    }
    let budget = 2;
    assert.strictEqual(await consumer.poll(() => budget-- > 0), 2);
    assert.strictEqual(recorded.length, 2);
    assert.strictEqual(consumer.position.seq, recorded[1].seq);
    assert.strictEqual(await consumer.poll(), 3, 'the rest follows');
  });

  test('a rewind while a recorder is looked up comes before the event', async (assert) => {
    let first = await insertEvent(querier(), realm, 'first.json');
    let second = await insertEvent(querier(), realm, 'second.json');
    let third = await insertEvent(querier(), realm, 'third.json');
    let rewound = false;
    consumer = new Consumer(
      {
        db: database.db,
        recorderFor: (event) => {
          // The second event's lookup loads a realm whose cursor lies at the
          // start, as a gained shard's would.
          if (event.seq === second && !rewound) {
            rewound = true;
            consumer.rewindTo(JOURNAL_START);
          }
          return {
            record: async (recordedEvent) => void recorded.push(recordedEvent),
          };
        },
      },
      JOURNAL_START,
    );
    assert.strictEqual(await consumer.poll(), 4);
    assert.deepEqual(
      recorded.map((event) => event.seq),
      [first, first, second, third],
      'the poll reads again from the rewind, and the event whose lookup moved the position comes after the events before it',
    );
    assert.strictEqual(consumer.position.seq, third);
  });

  test('the position starts at the lowest cursor, or the beginning', async (assert) => {
    let other = await insertRealm(database.db, {
      url: 'http://localhost:4201/other-user/other-realm/',
      diskId: 'other-user/other-realm',
    });
    await insertRealm(database.db, {
      url: 'http://localhost:4201/other-user/off-realm/',
      diskId: 'other-user/off-realm',
      enabled: false,
    });
    await insertRealm(database.db, {
      url: 'http://localhost:4201/other-user/published-realm/',
      kind: 'published',
      diskId: 'published-id',
    });
    let mineAt = await insertEventAt(querier(), realm);
    let otherAt = await insertEventAt(querier(), other);
    await setCursor(database.db, realm, mineAt);
    await setCursor(database.db, other, otherAt);
    let realms = await loadRecordedRealms({
      db: database.db,
      realmsRoot: '/realms',
      shardCount: 1,
      holds: () => true,
    });
    assert.deepEqual(
      [...realms.values()].map((loaded) => loaded.url).sort(),
      [
        'http://localhost:4201/other-user/other-realm/',
        'http://localhost:4201/test-user/test-realm/',
      ],
      'only enabled, unpublished realms are loaded',
    );
    assert.strictEqual(
      realms.get(realm.id)!.directory,
      '/realms/test-user/test-realm',
    );
    assert.deepEqual(realms.get(realm.id)!.cursor, mineAt);
    let position = positionOfCursors(cursorsOf(realms.values()));
    assert.deepEqual(position, mineAt, 'the lowest cursor');
    assert.deepEqual(
      positionOfCursors([mineAt, JOURNAL_START]),
      JOURNAL_START,
      'a realm that has recorded nothing starts from the beginning',
    );
    assert.deepEqual(positionOfCursors([]), JOURNAL_START);
    assert.true(
      comparePositions(position, {
        xid: await currentHorizon(database.db),
        seq: 0,
      }) < 0,
      'a committed event lies below the horizon',
    );
  });
});
