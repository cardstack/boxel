import QUnit from 'qunit';
const { module, test } = QUnit;
import type { LeaseLostError } from '../src/lease.ts';
import { LeaseManager, shardOf } from '../src/lease.ts';
import { setupTestDatabase, sleep, waitUntil } from './helpers.ts';

const RENEW_MS = 50;
const EXPIRY_MS = 300;
// The expiry of a task whose lease running out isn't what the test checks.
// Each tick must finish within (`RENEW_MS` + the task's expiry) / 2 of its
// start, and on a slow runner the tick that claims a shard can take longer
// than `EXPIRY_MS` allows, so the task would give the shard up before the test
// saw it held. Its `RENEW_MS` stays, so it renews and tries to take a shard as
// often.
const LONG_EXPIRY_MS = 5_000;

module('lease', (hooks) => {
  let database = setupTestDatabase(hooks);
  let managers: LeaseManager[] = [];
  // QUnit runs afterEach hooks last-registered first, so the managers stop
  // their timers before the database closes.
  hooks.afterEach(async () => {
    for (let created of managers.splice(0)) {
      await created.abandon();
    }
  });

  function manager(
    holder: string,
    { shardCount = 1, taskCount = 1, expiryMs = EXPIRY_MS } = {},
  ): LeaseManager {
    let created = new LeaseManager(database.another(), {
      shardCount,
      taskCount,
      renewMs: RENEW_MS,
      expiryMs,
      holder,
    });
    managers.push(created);
    return created;
  }

  async function holderOf(shard: number): Promise<string | undefined> {
    let rows = await database.db.execute(
      `SELECT holder FROM realm_historian_leases WHERE shard = $1`,
      { bind: [String(shard)] },
    );
    return rows[0]?.holder as string | undefined;
  }

  // How long until the shard's lease expires, by the database's clock, which
  // is the one the claim compares against.
  async function msUntilExpiry(shard: number): Promise<number> {
    let rows = await database.db.execute(
      `SELECT extract(epoch FROM expires_at - now()) * 1000 AS ms
       FROM realm_historian_leases WHERE shard = $1`,
      { bind: [String(shard)] },
    );
    return Number(rows[0].ms);
  }

  test('one task holds shard 0 and a second task waits', async (assert) => {
    // With the long expiry the row would outlast the test without renewals,
    // so the test checks that the renewals move its expiry.
    let first = manager('first', { expiryMs: LONG_EXPIRY_MS });
    let second = manager('second');
    await first.start(() => {});
    await second.start(() => {});
    assert.deepEqual(first.held, [0], 'the first task holds the shard');
    assert.deepEqual(second.held, [], 'the second task holds nothing');
    let claimedFor = await msUntilExpiry(0);
    await sleep(RENEW_MS * 4);
    assert.deepEqual(second.held, [], 'the second task keeps waiting');
    assert.deepEqual(first.held, [0], 'the first task still holds the shard');
    assert.strictEqual(await holderOf(0), 'first');
    let renewedFor = await msUntilExpiry(0);
    assert.true(
      renewedFor > claimedFor - RENEW_MS * 2,
      `the renewals moved the expiry (${Math.round(claimedFor)}ms left after the claim, ${Math.round(renewedFor)}ms after ${RENEW_MS * 4}ms)`,
    );
  });

  test('a holder that stops renewing loses the shard at the expiry', async (assert) => {
    let first = manager('first');
    let second = manager('second', { expiryMs: LONG_EXPIRY_MS });
    await first.start(() => {});
    await second.start(() => {});
    await first.abandon();
    // Measured from the row's own expiry, so a first claim slow enough to make
    // the first task give the shard up early doesn't fail the timing.
    let remaining = await msUntilExpiry(0);
    let checkedAt = Date.now();
    await waitUntil(() => second.held.length > 0, {
      what: 'the second task to take the shard',
    });
    let waited = Date.now() - checkedAt;
    assert.deepEqual(second.held, [0]);
    assert.true(
      waited >= remaining - RENEW_MS,
      `the shard was taken only once the lease expired (after ${waited}ms, with ${Math.round(remaining)}ms left)`,
    );
    assert.strictEqual(await holderOf(0), 'second');
  });

  test('a released shard is taken on the next tick', async (assert) => {
    let first = manager('first', { expiryMs: LONG_EXPIRY_MS });
    let second = manager('second', { expiryMs: LONG_EXPIRY_MS });
    await first.start(() => {});
    await second.start(() => {});
    let releasedAt = Date.now();
    await first.stop();
    await waitUntil(() => second.held.length > 0, {
      what: 'the second task to take the shard',
    });
    let waited = Date.now() - releasedAt;
    assert.true(
      waited < LONG_EXPIRY_MS,
      `the shard was taken before the lease would have expired (after ${waited}ms)`,
    );
    assert.strictEqual(await holderOf(0), 'second');
  });

  test('a shard taken by another holder is reported lost', async (assert) => {
    let first = manager('first');
    let lost: LeaseLostError | undefined;
    await first.start((error) => (lost = error));
    await database.db.execute(
      `UPDATE realm_historian_leases
       SET holder = 'intruder', expires_at = now() + interval '1 hour'
       WHERE shard = '0'`,
    );
    await waitUntil(() => lost !== undefined, { what: 'the loss report' });
    assert.deepEqual(lost!.shards, [0]);
    assert.deepEqual(first.held, [], 'the task holds nothing after the loss');
    assert.strictEqual(
      await holderOf(0),
      'intruder',
      'the lost row is left to its new holder',
    );
  });

  test("a stop after a loss releases the rows still the holder's, and only those", async (assert) => {
    let first = manager('first', { shardCount: 2 });
    let lost: LeaseLostError | undefined;
    await first.start((error) => (lost = error));
    assert.deepEqual(first.held, [0, 1]);
    await database.db.execute(
      `UPDATE realm_historian_leases
       SET holder = 'intruder', expires_at = now() + interval '1 hour'
       WHERE shard = '0'`,
    );
    await waitUntil(() => lost !== undefined, { what: 'the loss report' });
    assert.deepEqual(lost!.shards, [0]);
    assert.deepEqual(first.held, [], 'the task holds nothing after the loss');
    assert.strictEqual(await holderOf(1), 'first');
    await first.stop();
    assert.strictEqual(
      await holderOf(0),
      'intruder',
      'the taken row is left to its new holder',
    );
    assert.strictEqual(
      await holderOf(1),
      undefined,
      "the row still the task's is released",
    );
  });

  test('a renewal still pending at its deadline is reported lost', async (assert) => {
    let first = manager('first');
    let lost: LeaseLostError | undefined;
    await first.start((error) => (lost = error));
    // Another transaction locks the lease row, so the next renewal waits on
    // it.
    let unlock!: () => void;
    let unlocked = new Promise<void>((resolve) => (unlock = resolve));
    let locked!: () => void;
    let isLocked = new Promise<void>((resolve) => (locked = resolve));
    let blocker = database.another().withTransaction(async (tx) => {
      await tx([
        `SELECT shard FROM realm_historian_leases WHERE shard = '0' FOR UPDATE`,
      ]);
      locked();
      await unlocked;
    });
    await isLocked;
    let lockedAt = Date.now();
    try {
      await waitUntil(() => lost !== undefined, {
        timeoutMs: EXPIRY_MS * 2,
        what: 'the loss report',
      });
    } finally {
      // The manager's teardown waits for the blocked renewal.
      unlock();
      await blocker;
    }
    let waited = Date.now() - lockedAt;
    assert.true(
      waited < EXPIRY_MS,
      `the loss was reported before the lease could expire (after ${waited}ms)`,
    );
    assert.deepEqual(lost!.shards, [0]);
    assert.true(
      lost!.message.includes('waiting on its renewal'),
      `the loss names the query it was waiting on (${lost!.message})`,
    );
    assert.deepEqual(first.held, [], 'the task holds nothing after the loss');
    await sleep(RENEW_MS * 3);
    assert.deepEqual(
      first.held,
      [],
      'the renewal that finishes late claims nothing',
    );
    await first.stop();
    assert.strictEqual(
      await holderOf(0),
      undefined,
      'a stop releases the row the late renewal kept',
    );
  });

  test('the tasks of one service share the shards evenly', async (assert) => {
    let first = manager('first', {
      shardCount: 4,
      taskCount: 2,
      expiryMs: LONG_EXPIRY_MS,
    });
    let second = manager('second', {
      shardCount: 4,
      taskCount: 2,
      expiryMs: LONG_EXPIRY_MS,
    });
    await first.start(() => {});
    await second.start(() => {});
    assert.deepEqual(first.held, [0, 1]);
    assert.deepEqual(second.held, [2, 3]);
  });

  test('shardOf is stable and within range', (assert) => {
    let ids = [
      '0b7c3a1e-6d2f-4a5b-9c8d-1e2f3a4b5c6d',
      '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a',
      '12345678-9abc-4def-8123-456789abcdef',
      'fedcba98-7654-4321-8fed-cba987654321',
    ];
    let shards = ids.map((id) => shardOf(id, 64));
    assert.deepEqual(
      shards,
      ids.map((id) => shardOf(id, 64)),
      'the same id hashes to the same shard',
    );
    assert.true(shards.every((shard) => shard >= 0 && shard < 64));
    assert.true(
      new Set(shards).size > 1,
      'different ids land in different shards',
    );
    assert.true(ids.every((id) => shardOf(id, 1) === 0));
  });
});
