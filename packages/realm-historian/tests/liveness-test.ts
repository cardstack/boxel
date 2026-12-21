import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  horizonAgeMs,
  SHARD_LEASES_SQL,
  shardLeases,
  UNRECORDED_EVENTS_SQL,
  unrecordedEvents,
} from '../src/liveness.ts';
import {
  appendEvent,
  insertRealm,
  setCursor,
  setupTestDatabase,
  sleep,
} from './helpers.ts';

module('liveness', (hooks) => {
  let database = setupTestDatabase(hooks);

  test('the README quotes the liveness queries as they run', async (assert) => {
    let readme = await readFile(
      join(import.meta.dirname, '..', 'README.md'),
      'utf8',
    );
    let start = readme.indexOf('## Telemetry and liveness');
    let section = readme.slice(start, readme.indexOf('\n## ', start + 1));
    let normalize = (sql: string) =>
      sql.replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
    let quoted = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) =>
      normalize(match[1]),
    );
    assert.deepEqual(quoted, [
      normalize(SHARD_LEASES_SQL),
      normalize(UNRECORDED_EVENTS_SQL),
    ]);
  });

  test("every shard's lease, with no holder for a shard nobody holds or whose lease expired", async (assert) => {
    assert.deepEqual(
      await shardLeases(database.db, 3),
      [
        { shard: 0, holder: null },
        { shard: 1, holder: null },
        { shard: 2, holder: null },
      ],
      'no task running',
    );
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at) VALUES
         ('0', 'task-a', now() + interval '1 minute'),
         ('1', 'task-b', now() - interval '1 second'),
         ('2', 'task-a', now() + interval '1 minute')`,
    );
    assert.deepEqual(
      await shardLeases(database.db, 3),
      [
        { shard: 0, holder: 'task-a' },
        { shard: 1, holder: null },
        { shard: 2, holder: 'task-a' },
      ],
      'the expired lease counts as unheld',
    );
  });

  test("each recorded realm's unrecorded events and the oldest one's age", async (assert) => {
    let minuteAgo = new Date(Date.now() - 60_000);
    let behind = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/behind/',
      diskId: 'behind',
    });
    let recorded = await appendEvent(database.db, behind, {
      changes: [{ path: 'a.json', status: 'M' }],
      occurredAt: new Date(Date.now() - 120_000),
    });
    await setCursor(database.db, behind, recorded);
    for (let path of ['b.json', 'c.json']) {
      await appendEvent(database.db, behind, {
        changes: [{ path, status: 'M' }],
        occurredAt: minuteAgo,
      });
    }
    let caughtUp = await insertRealm(database.db, {
      url: 'http://localhost:4201/test-user/caught-up/',
      diskId: 'caught-up',
    });
    await setCursor(
      database.db,
      caughtUp,
      await appendEvent(database.db, caughtUp, {
        changes: [{ path: 'a.json', status: 'M' }],
      }),
    );
    // Realms that don't record: their events are never unrecorded.
    for (let [name, options] of [
      ['disabled', { enabled: false }],
      ['published', { kind: 'published' as const }],
    ] as const) {
      let realm = await insertRealm(database.db, {
        url: `http://localhost:4201/test-user/${name}/`,
        diskId: name,
        ...options,
      });
      await appendEvent(database.db, realm, {
        changes: [{ path: 'a.json', status: 'M' }],
        occurredAt: minuteAgo,
      });
    }

    let rows = await unrecordedEvents(database.db);
    assert.deepEqual(
      rows.map(({ realmId, url, events }) => ({ realmId, url, events })),
      [{ realmId: behind.id, url: behind.url, events: 2 }],
      'only the realm with events past its cursor',
    );
    let age = rows[0].oldestUnrecordedMs;
    assert.true(
      age >= 60_000 ? age < 110_000 : false,
      `the age is the oldest unrecorded event's, not the recorded one's: ${age}`,
    );
    assert.deepEqual(
      (await unrecordedEvents(database.db, [caughtUp.id])).map(
        ({ realmId }) => realmId,
      ),
      [],
      "a task's realms leave out another's backlog",
    );
    assert.deepEqual(
      (await unrecordedEvents(database.db, [caughtUp.id, behind.id])).map(
        ({ realmId }) => realmId,
      ),
      [behind.id],
      "and keep its own realms'",
    );
  });

  test("the visibility horizon's age is how long a transaction that holds it has been open", async (assert) => {
    let measured: number | undefined;
    await database.db.withTransaction(async (query) => {
      // Taking a transaction id, as a write does, holds the horizon.
      await query([`SELECT pg_current_xact_id()`]);
      await sleep(300);
      measured = await horizonAgeMs(database.db);
    });
    assert.true(
      (measured ?? 0) >= 300,
      `at least the 300 ms it was held: ${measured}`,
    );
  });
});
