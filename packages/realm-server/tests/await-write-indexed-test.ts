import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getQueueJobCoalesceHandler,
  type Expression,
  type QueueCoalesceCandidate,
  type QueueJobSpec,
} from '@cardstack/runtime-common';
import '@cardstack/runtime-common/tasks/indexer';
import {
  awaitWriteIndexed,
  awaitWritesIndexed,
  indexingConcurrencyGroup,
  makeIncrementalArgsWithCallerMetadata,
  WRITE_ENQUEUE_GRACE_MS,
  writeIndexCarriersQuery,
} from '@cardstack/runtime-common/jobs/indexing';
import { setupDB } from './helpers/index.ts';

const realmURL = 'http://localhost:4201/test/';
const otherRealmURL = 'http://localhost:4201/other/';
const INDEX = 'jobs_incremental_index_client_request_id_idx';

interface SeededJob {
  status?: 'unfulfilled' | 'resolved' | 'rejected';
  // The writes the job indexes, as `coalescedCallers` records them. Empty for
  // a dependents or follow-up job, which a commit enqueues with no callers.
  callers?: { clientRequestId: string | null; initiatedBy?: string }[];
  result?: unknown;
  realm?: string;
}

// An `incremental-index` job in a writer lane of a realm's index family, as
// a realm server publishes one.
async function seedJob(
  dbAdapter: PgAdapter,
  {
    status = 'unfulfilled',
    callers = [],
    result = null,
    realm = realmURL,
  }: SeededJob,
): Promise<number> {
  let family = indexingConcurrencyGroup(realm);
  let [{ id }] = (await dbAdapter.execute(
    `INSERT INTO jobs (job_type, concurrency_group, lane_family, timeout, priority, args, status, result)
       VALUES ('incremental-index', $1, $2, 600, 10, $3::jsonb, $4, $5::jsonb)
       RETURNING id`,
    {
      bind: [
        `${family}#user:@writer:localhost`,
        family,
        JSON.stringify({
          realmURL: realm,
          changes: [],
          coalescedCallers: callers.map((caller, index) => ({
            waiterId: `waiter-${index}`,
            clientRequestId: caller.clientRequestId,
            urls: [],
            clientAuthored: null,
            initiatedBy: caller.initiatedBy ?? null,
            announcesPass: false,
          })),
        }),
        status,
        result === null ? null : JSON.stringify(result),
      ],
    },
  )) as { id: number }[];
  return Number(id);
}

async function finish(
  dbAdapter: PgAdapter,
  jobId: number,
  status: 'resolved' | 'rejected',
  result: unknown,
) {
  await dbAdapter.execute(
    `UPDATE jobs SET status = $2, result = $3::jsonb, finished_at = NOW() WHERE id = $1`,
    { bind: [jobId, status, JSON.stringify(result)] },
  );
  await dbAdapter.execute(`NOTIFY jobs_finished`);
}

function indexed(invalidations: string[], phaseTimings: object = {}) {
  return {
    invalidations,
    ignoreData: {},
    stats: {},
    phaseTimings,
  };
}

// The adapter as a busy connection pool leaves it once `stall` is called:
// every query from then on waits for a connection that never frees.
function stallable(adapter: PgAdapter): { adapter: PgAdapter; stall(): void } {
  let stalled = false;
  let proxy = new Proxy(adapter, {
    get(target, prop) {
      if (prop === 'execute') {
        return (...args: Parameters<PgAdapter['execute']>) =>
          stalled ? new Promise(() => {}) : target.execute(...args);
      }
      let value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    adapter: proxy,
    stall() {
      stalled = true;
    },
  };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  setupDB(hooks, {
    beforeEach: async (adapter) => {
      dbAdapter = adapter;
    },
  });

  test('a write no index job carries has no index pass', async function (assert) {
    await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'another-write' }],
      result: indexed([`${realmURL}a.json`]),
    });
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, { kind: 'no-index-pass' });
  });

  test("another realm's job is never found", async function (assert) {
    await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'this-write' }],
      result: indexed([`${otherRealmURL}a.json`]),
      realm: otherRealmURL,
    });
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, { kind: 'no-index-pass' });
  });

  test('a job queued shortly after the check starts is found, not taken for no index pass', async function (assert) {
    let waiting = awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 10_000,
    });
    let jobId: number | undefined;
    await new Promise((resolve) => setTimeout(resolve, 500));
    jobId = await seedJob(dbAdapter, {
      callers: [
        { clientRequestId: 'this-write', initiatedBy: '@writer:localhost' },
      ],
    });
    await finish(dbAdapter, jobId, 'resolved', indexed([`${realmURL}a.json`]));
    let outcome = await waiting;
    assert.strictEqual(outcome.kind, 'indexed');
    assert.deepEqual(outcome.kind === 'indexed' ? outcome.jobIds : undefined, [
      jobId,
    ]);
  });

  test('with no job for the write, the check answers no index pass once it has looked for a while, without using up its wait', async function (assert) {
    let started = Date.now();
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 20_000,
    });
    let elapsed = Date.now() - started;
    assert.deepEqual(outcome, { kind: 'no-index-pass' });
    assert.ok(
      elapsed >= WRITE_ENQUEUE_GRACE_MS - 50,
      `it looked again before answering (${elapsed} ms)`,
    );
    assert.ok(elapsed < 10_000, `it did not wait out its wait (${elapsed} ms)`);
  });

  test('a job that has not finished is pending, and its finish ends the wait', async function (assert) {
    let jobId = await seedJob(dbAdapter, {
      callers: [
        { clientRequestId: 'this-write', initiatedBy: '@writer:localhost' },
      ],
    });
    let pending = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 50,
    });
    assert.deepEqual(
      pending,
      { kind: 'pending', jobIds: [jobId], writers: ['@writer:localhost'] },
      'a pending write names its writer, as an indexed one does',
    );
    let queuedAt = Date.now();
    let queued = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 20_000,
      untilQueued: true,
    });
    assert.strictEqual(queued.kind, 'pending', 'asked only until it is queued');
    assert.ok(
      Date.now() - queuedAt < 1_000,
      'a queued job answers at once, without waiting on its indexing',
    );

    let started = Date.now();
    let waiting = awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 20_000,
    });
    setTimeout(() => {
      void finish(
        dbAdapter,
        jobId,
        'resolved',
        indexed([`${realmURL}b.json`, `${realmURL}a.json`]),
      );
    }, 200);
    let outcome = await waiting;
    assert.deepEqual(outcome, {
      kind: 'indexed',
      jobIds: [jobId],
      urls: [`${realmURL}a.json`, `${realmURL}b.json`],
      writers: ['@writer:localhost'],
      complete: true,
    });
    assert.ok(
      Date.now() - started < 10_000,
      'the wait ended when the job finished, well before its limit',
    );
  });

  test('a wait the database never answers ends on time, with the write pending', async function (assert) {
    await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'this-write' }],
      result: indexed([`${realmURL}a.json`]),
    });
    let busy = stallable(dbAdapter);
    busy.stall();
    let started = Date.now();
    let outcomes = await awaitWritesIndexed(
      busy.adapter,
      realmURL,
      ['this-write', 'that-write'],
      { timeoutMs: 500 },
    );
    let elapsed = Date.now() - started;
    assert.deepEqual(outcomes, [
      { kind: 'pending', jobIds: [], writers: [], unread: true },
      { kind: 'pending', jobIds: [], writers: [], unread: true },
    ]);
    assert.ok(elapsed < 1_000, `it answered within its wait (${elapsed} ms)`);
  });

  test('a short wait with no job for the write answers no index pass', async function (assert) {
    for (let [timeoutMs, untilQueued] of [
      [300, false],
      [WRITE_ENQUEUE_GRACE_MS, false],
      [WRITE_ENQUEUE_GRACE_MS, true],
    ] as const) {
      let started = Date.now();
      let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
        timeoutMs,
        ...(untilQueued ? { untilQueued: true as const } : {}),
      });
      let elapsed = Date.now() - started;
      let label = `${timeoutMs} ms${untilQueued ? ', until queued' : ''}`;
      assert.deepEqual(outcome, { kind: 'no-index-pass' }, label);
      assert.ok(
        elapsed < timeoutMs + 300,
        `${label}: answered within its wait (${elapsed} ms)`,
      );
    }
  });

  test("a wait that runs out while it looks for the write's job answers on time, with what it last read", async function (assert) {
    let busy = stallable(dbAdapter);
    let started = Date.now();
    let waiting = awaitWriteIndexed(busy.adapter, realmURL, 'this-write', {
      timeoutMs: 1_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    busy.stall();
    let outcome = await waiting;
    let elapsed = Date.now() - started;
    assert.deepEqual(outcome, { kind: 'no-index-pass' });
    assert.ok(elapsed < 1_500, `it answered within its wait (${elapsed} ms)`);
  });

  test("a merged job is found by each write it carries, and names only that write's writer", async function (assert) {
    let jobId = await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [
        { clientRequestId: 'first-write', initiatedBy: '@first:localhost' },
        { clientRequestId: 'second-write', initiatedBy: '@second:localhost' },
      ],
      result: indexed([`${realmURL}a.json`]),
    });
    for (let [id, writer] of [
      ['first-write', '@first:localhost'],
      ['second-write', '@second:localhost'],
    ]) {
      let outcome = await awaitWriteIndexed(dbAdapter, realmURL, id, {
        timeoutMs: 0,
      });
      assert.deepEqual(
        outcome,
        {
          kind: 'indexed',
          jobIds: [jobId],
          urls: [`${realmURL}a.json`],
          writers: [writer],
          complete: true,
        },
        `${id} is found`,
      );
    }
  });

  test('a writer who was not signed in is recorded as null, beside the others', async function (assert) {
    let jobId = await seedJob(dbAdapter, {
      callers: [
        { clientRequestId: 'this-write', initiatedBy: '@writer:localhost' },
        { clientRequestId: 'this-write' },
      ],
    });
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, {
      kind: 'pending',
      jobIds: [jobId],
      writers: ['@writer:localhost', null],
    });
  });

  test('several writes are each answered in one wait, in the order named, and the last to settle ends it', async function (assert) {
    let done = await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'done-write' }],
      result: indexed([`${realmURL}done.json`]),
    });
    let rejected = await seedJob(dbAdapter, {
      status: 'rejected',
      callers: [{ clientRequestId: 'failed-write' }],
      result: { status: 500, message: 'the pass broke' },
    });
    let later = await seedJob(dbAdapter, {
      callers: [{ clientRequestId: 'later-write' }],
    });
    let started = Date.now();
    let waiting = awaitWritesIndexed(
      dbAdapter,
      realmURL,
      ['later-write', 'no-such-write', 'done-write', 'failed-write'],
      { timeoutMs: 20_000 },
    );
    setTimeout(() => {
      void finish(dbAdapter, later, 'resolved', indexed([`${realmURL}b.json`]));
    }, 200);
    assert.deepEqual(await waiting, [
      {
        kind: 'indexed',
        jobIds: [later],
        urls: [`${realmURL}b.json`],
        writers: [null],
        complete: true,
      },
      { kind: 'no-index-pass' },
      {
        kind: 'indexed',
        jobIds: [done],
        urls: [`${realmURL}done.json`],
        writers: [null],
        complete: true,
      },
      {
        kind: 'index-failed',
        jobId: rejected,
        message: 'the pass broke',
        writers: [null],
      },
    ]);
    assert.ok(
      Date.now() - started < 10_000,
      'the wait ended once every write had settled, well before its limit',
    );

    let still = await seedJob(dbAdapter, {
      callers: [{ clientRequestId: 'still-write' }],
    });
    assert.deepEqual(
      await awaitWritesIndexed(
        dbAdapter,
        realmURL,
        ['done-write', 'still-write'],
        { timeoutMs: 300 },
      ),
      [
        {
          kind: 'indexed',
          jobIds: [done],
          urls: [`${realmURL}done.json`],
          writers: [null],
          complete: true,
        },
        { kind: 'pending', jobIds: [still], writers: [null] },
      ],
      'a write still indexing when the wait runs out is pending beside the settled ones',
    );
  });

  test('a job that handed its work off counts as the job it handed it to', async function (assert) {
    let to = await seedJob(dbAdapter, {
      callers: [{ clientRequestId: 'this-write' }],
    });
    // The job the write was first published to, which handed off before
    // committing: it resolves with no invalidations of its own.
    await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'this-write' }],
      result: { handedOffTo: to },
    });
    let pending = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(pending, {
      kind: 'pending',
      jobIds: [to],
      writers: [null],
    });

    await finish(dbAdapter, to, 'resolved', indexed([`${realmURL}a.json`]));
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, {
      kind: 'indexed',
      jobIds: [to],
      urls: [`${realmURL}a.json`],
      writers: [null],
      complete: true,
    });
  });

  test("a job's dependents job and follow-up job are part of the write", async function (assert) {
    let dependents = await seedJob(dbAdapter, {});
    let followUp = await seedJob(dbAdapter, {});
    let jobId = await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'this-write' }],
      result: indexed([`${realmURL}a.json`], {
        dependentsJobId: dependents,
        leftDependents: 30,
        followUpJobId: followUp,
      }),
    });
    let pending = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(
      pending,
      { kind: 'pending', jobIds: [dependents, followUp], writers: [null] },
      'the write is pending while the jobs it left work to are',
    );

    await finish(
      dbAdapter,
      dependents,
      'resolved',
      indexed([`${realmURL}d.json`]),
    );
    await finish(
      dbAdapter,
      followUp,
      'resolved',
      indexed([`${realmURL}f.json`]),
    );
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, {
      kind: 'indexed',
      jobIds: [jobId, dependents, followUp],
      urls: [`${realmURL}a.json`, `${realmURL}d.json`, `${realmURL}f.json`],
      writers: [null],
      complete: true,
    });
  });

  test('a chain of jobs longer than one report follows is indexed but not complete', async function (assert) {
    // Seventeen finished jobs, each leaving a follow-up to the next. The
    // last is seeded first so each can name the one after it.
    let chain: number[] = [];
    let next: number | undefined;
    for (let index = 16; index >= 1; index--) {
      next = await seedJob(dbAdapter, {
        status: 'resolved',
        result: indexed(
          [`${realmURL}${index}.json`],
          next === undefined ? {} : { followUpJobId: next },
        ),
      });
      chain.unshift(next);
    }
    let first = await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'long-write' }],
      result: indexed([`${realmURL}0.json`], { followUpJobId: chain[0] }),
    });
    chain.unshift(first);

    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'long-write', {
      timeoutMs: 5_000,
    });
    assert.deepEqual(
      outcome,
      {
        kind: 'indexed',
        jobIds: chain.slice(0, 16),
        urls: chain
          .slice(0, 16)
          .map((_, index) => `${realmURL}${index}.json`)
          .sort(),
        writers: [null],
        complete: false,
      },
      'the first 16 jobs are followed, and the answer says the rest were left out',
    );
  });

  test('a rejected job, or a rejected job it left work to, fails the write with its message', async function (assert) {
    await seedJob(dbAdapter, {
      status: 'rejected',
      callers: [{ clientRequestId: 'rejected-write' }],
      result: {
        message: 'injected failure',
        stack: 'Error: injected failure\n    at somewhere',
      },
    });
    let rejected = await awaitWriteIndexed(
      dbAdapter,
      realmURL,
      'rejected-write',
      {
        timeoutMs: 0,
      },
    );
    assert.strictEqual(rejected.kind, 'index-failed');
    assert.strictEqual(
      (rejected as { message: string }).message,
      'injected failure',
      'the message, not the stack',
    );

    let dependents = await seedJob(dbAdapter, {
      status: 'rejected',
      result: { status: 500, message: 'Job abandoned after 2 attempts' },
    });
    await seedJob(dbAdapter, {
      status: 'resolved',
      callers: [{ clientRequestId: 'this-write' }],
      result: indexed([`${realmURL}a.json`], { dependentsJobId: dependents }),
    });
    let outcome = await awaitWriteIndexed(dbAdapter, realmURL, 'this-write', {
      timeoutMs: 0,
    });
    assert.deepEqual(outcome, {
      kind: 'index-failed',
      jobId: dependents,
      message: 'Job abandoned after 2 attempts',
      writers: [null],
    });
  });

  // Asserted with sequential scans disabled, because on a small table the
  // planner would choose one whatever indexes exist. `SET LOCAL` reverts with
  // the transaction.
  test('the lookup by client request id comes from its index', async function (assert) {
    let plan = await dbAdapter.withConnection(async (query) => {
      await query(['BEGIN']);
      await query(['SET LOCAL enable_seqscan = off']);
      let rows = await query([
        'EXPLAIN (FORMAT JSON)',
        ...(writeIndexCarriersQuery(realmURL, [
          'this-write',
          'that-write',
        ]) as Expression),
      ]);
      await query(['COMMIT']);
      return JSON.stringify(rows);
    });
    assert.ok(
      plan.includes(INDEX),
      `the lookup should use ${INDEX}; got: ${plan}`,
    );
  });

  // A report on one write finds it only if the job that indexes it records
  // its id. The one way into a job that records nothing is attaching to a job
  // a worker already holds, which updates no args; the write paths that send
  // an id set `announcesOwnWrite`, which the rule never lets attach that way.
  module('the incremental coalesce rule and client request ids', function () {
    let coalesce = getQueueJobCoalesceHandler('incremental-index')!;
    let family = indexingConcurrencyGroup(realmURL);

    function publish(
      clientRequestId: string,
      flags: { readsOwnWrite?: boolean; announcesOwnWrite?: boolean },
    ): QueueJobSpec {
      return {
        jobType: 'incremental-index',
        priority: 10,
        timeout: 600,
        concurrencyGroup: `${family}#user:@writer:localhost`,
        laneFamily: family,
        args: makeIncrementalArgsWithCallerMetadata(
          {
            realmURL,
            realmUsername: 'owner',
            changes: [{ url: `${realmURL}a.json`, operation: 'update' }],
            ignoreData: {},
            ...flags,
          },
          clientRequestId,
          { initiatedBy: '@writer:localhost' },
        ),
      } as QueueJobSpec;
    }

    function job(id: number, clientRequestId: string): QueueCoalesceCandidate {
      return { ...publish(clientRequestId, { announcesOwnWrite: true }), id };
    }

    function idsIn(args: unknown): (string | null)[] {
      return (
        (args as { coalescedCallers: { clientRequestId: string | null }[] })
          .coalescedCallers ?? []
      ).map((caller) => caller.clientRequestId);
    }

    for (let [name, flags] of [
      ['a write that announces its pass', { announcesOwnWrite: true }],
      [
        'a write that reads its own write and announces its pass',
        { readsOwnWrite: true, announcesOwnWrite: true },
      ],
    ] as const) {
      test(`${name} never attaches to a running job, which would not record its id`, function (assert) {
        let decision = coalesce({
          incoming: publish('this-write', flags),
          candidates: [],
          inFlightCandidates: [job(41, 'earlier-write')],
        });
        assert.strictEqual(
          decision.type,
          'insert',
          'it gets a job of its own, whose args carry its id',
        );
      });

      test(`${name} joining a pending job adds its id to that job`, function (assert) {
        let decision = coalesce({
          incoming: publish('this-write', flags),
          candidates: [job(42, 'earlier-write')],
          inFlightCandidates: [job(41, 'running-write')],
        });
        assert.strictEqual(decision.type, 'join');
        assert.strictEqual((decision as { jobId: number }).jobId, 42);
        assert.deepEqual(
          idsIn((decision as { update?: { args?: unknown } }).update?.args),
          ['earlier-write', 'this-write'],
        );
      });
    }
  });
});
