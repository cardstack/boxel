import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
} from './helpers/index.ts';

import {
  describeQueueWait,
  PgAdapter,
  PgQueuePublisher,
  PgQueueRunner,
} from '@cardstack/postgres';

import type {
  PgPrimitive,
  QueueCoalesceContext,
  QueuePublishArgs,
  QueuePublisher,
  QueueRunner,
} from '@cardstack/runtime-common';
import {
  automationInitiatedPriority,
  Deferred,
  forceCancelJobById,
  INDEX_JOB_TYPES,
  registerQueueJobDefinition,
  systemInitiatedPrerenderHtmlPriority,
  systemInitiatedPriority,
  userInitiatedPrerenderHtmlPriority,
  userInitiatedPriority,
} from '@cardstack/runtime-common';
import { JobClaimHold } from '@cardstack/runtime-common/jobs/claim-hold';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import {
  handedOffResult,
  heartbeatJob,
  jobHeartbeatRegistered,
  jobReleased,
} from '@cardstack/runtime-common/queue';
import {
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  makeIncrementalArgsWithCallerMetadata,
  mapIncrementalDoneResult,
  type IncrementalIndexEnqueueArgs,
} from '@cardstack/runtime-common/jobs/indexing';
import {
  FROM_SCRATCH_JOB_TIMEOUT_SEC,
  type FromScratchArgs,
  type FromScratchResult,
  type IncrementalDoneResult,
} from '@cardstack/runtime-common/tasks/indexer';
import { FULL_REINDEX_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/full-reindex';
import queueTests from '@cardstack/runtime-common/tests/queue-test';
import {
  finalizeOrphanedReservations,
  orphanedReservationReason,
} from '../lib/finalize-orphan-reservations.ts';
import { basename } from 'path';

module(basename(import.meta.filename), function () {
  module('queue', function (hooks) {
    let publisher: QueuePublisher;
    let runner: QueueRunner;
    let adapter: PgAdapter;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      publisher = new PgQueuePublisher(adapter);
      runner = new PgQueueRunner({ adapter, workerId: 'q1', maxTimeoutSec: 2 });
      await runner.start();
    });

    hooks.afterEach(async function () {
      await runner.destroy();
      await publisher.destroy();
      await closeTestPgAdapter(adapter);
    });

    async function publishFromScratchIndexJob(args: {
      args: Omit<FromScratchArgs, 'clearLastModified'> & {
        clearLastModified?: boolean;
      };
      priority: number;
    }) {
      return await publisher.publish<FromScratchResult>({
        jobType: 'from-scratch-index',
        concurrencyGroup: `indexing:${args.args.realmURL}`,
        timeout: FROM_SCRATCH_JOB_TIMEOUT_SEC,
        priority: args.priority,
        args: { clearLastModified: false, ...args.args },
      });
    }

    async function publishIncrementalIndexJob(args: {
      args: IncrementalIndexEnqueueArgs;
      clientRequestId: string | null;
      priority?: number;
      initiatedBy?: string[];
      realmEvents?: boolean;
    }) {
      let priority = args.priority ?? userInitiatedPriority;
      return await publisher.publish<IncrementalDoneResult>({
        jobType: 'incremental-index',
        concurrencyGroup: `indexing:${args.args.realmURL}`,
        timeout: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
        priority,
        args: makeIncrementalArgsWithCallerMetadata(
          args.args,
          args.clientRequestId,
          args.realmEvents === undefined
            ? undefined
            : { realmEvents: args.realmEvents },
        ),
        ...(args.initiatedBy ? { initiatedBy: args.initiatedBy } : {}),
        mapResult: mapIncrementalDoneResult(args.clientRequestId),
      });
    }

    test('it can run a job', async function (assert) {
      await runSharedTest(queueTests, assert, { runner, publisher });
    });

    test(`a job can throw an exception`, async function (assert) {
      await runSharedTest(queueTests, assert, { runner, publisher });
    });

    test('jobs are processed serially within a particular queue', async function (assert) {
      await runSharedTest(queueTests, assert, { runner, publisher });
    });

    test('coalesce can join pending jobs and map waiter-specific results', async function (assert) {
      await runSharedTest(queueTests, assert, { runner, publisher });
    });

    test('coalesce can join pending jobs and map waiter-specific rejected results', async function (assert) {
      await runSharedTest(queueTests, assert, { runner, publisher });
    });

    test('a runner only claims job types it has a handler for', async function (assert) {
      // A worker that claimed a type it can't run would finalize the job as
      // rejected, permanently discarding work that a differently-configured
      // worker (e.g. a newer version mid rolling-deploy) could have
      // completed — so the claim query must skip unregistered types.
      runner.register('known-job', async (arg: number) => arg);

      let unknownJob = await publisher.publish<number>({
        jobType: 'job-with-no-handler-here',
        concurrencyGroup: 'handler-filter-group',
        timeout: 30,
        args: 1,
      });
      let knownJob = await publisher.publish<number>({
        jobType: 'known-job',
        concurrencyGroup: 'handler-filter-group-2',
        timeout: 30,
        args: 7,
      });

      // the unknown job is older, so by the time the worker has polled past
      // it and completed the known job, it has decided to leave the unknown
      // job alone
      assert.strictEqual(await knownJob.done, 7, 'registered job type runs');

      let rows = (await adapter.execute(
        `SELECT status,
           (SELECT COUNT(*)::int FROM job_reservations r
             WHERE r.job_id = jobs.id) AS reservation_count
         FROM jobs WHERE id = $1`,
        { bind: [unknownJob.id] },
      )) as { status: string; reservation_count: number }[];
      assert.strictEqual(
        rows[0].status,
        'unfulfilled',
        'job with no local handler stays pending for a capable worker',
      );
      assert.strictEqual(
        rows[0].reservation_count,
        0,
        'job with no local handler is never reserved',
      );
    });

    test('a lease outlives the handler deadline it protects', async function (assert) {
      // The deadline and the lease used to expire together, so a handler that
      // hit its deadline found the job already claimable and raced a peer to
      // record its own outcome. Losing that race discards the verdict and the
      // job runs again — every attempt losing it the same way. The lease has
      // to outlast the deadline for the handler to have an uncontested moment
      // to finalize in.
      let releaseHandler!: () => void;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register('lease-margin-job', async () => {
          resolveStarted();
          await new Promise<void>((res) => (releaseHandler = res));
          return 1;
        });
      });

      let job = await publisher.publish<number>({
        jobType: 'lease-margin-job',
        concurrencyGroup: 'lease-margin-group',
        // Larger than the runner's `maxTimeoutSec: 2`, so the deadline is
        // clamped to 2s and the expected margin is unambiguous.
        timeout: 600,
        args: 1,
      });
      await handlerStarted;

      let rows = (await adapter.execute(
        `SELECT EXTRACT(EPOCH FROM (locked_until - NOW()))::float AS remaining_s
         FROM job_reservations WHERE job_id = $1 AND completed_at IS NULL`,
        { bind: [job.id] },
      )) as unknown as { remaining_s: number }[];
      assert.strictEqual(rows.length, 1, 'the running job holds one lease');

      // The deadline is 2s (clamped). Anything at or under that means the
      // lease lapses the moment the handler is cut off, which is the race.
      assert.true(
        rows[0].remaining_s > 2,
        `the lease outlasts the 2s deadline (remaining ${rows[0].remaining_s.toFixed(1)}s)`,
      );

      releaseHandler();
      assert.strictEqual(await job.done, 1, 'the handler still completes');
    });

    test('a job that keeps reporting progress outlives its deadline', async function (assert) {
      // `timeout` bounds time without progress, not total runtime. A pass over
      // a large realm is not stuck because it is taking a while — and bounding
      // total runtime made such a realm impossible to finish, because the
      // deadline expired mid-pass however many times it was retried.
      let releaseHandler!: () => void;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register(
          'heartbeat-job',
          async (args: { jobInfo?: { reservationId: number } }) => {
            resolveStarted();
            // Beat faster than the 2s deadline for longer than the deadline,
            // so an unheartbeated job would certainly have been cut off.
            let beating = setInterval(
              () => heartbeatJob(args.jobInfo?.reservationId),
              200,
            );
            try {
              await new Promise<void>((res) => (releaseHandler = res));
            } finally {
              clearInterval(beating);
            }
            return { survived: true };
          },
        );
      });

      let job = await publisher.publish<{ survived: boolean }>({
        jobType: 'heartbeat-job',
        concurrencyGroup: 'heartbeat-group',
        timeout: 600, // clamped to the runner's maxTimeoutSec: 2
        // An object: the queue attaches `jobInfo` to object args only, and
        // the reservation id it carries is what a heartbeat is keyed by.
        args: { n: 1 },
      });
      await handlerStarted;
      await new Promise((res) => setTimeout(res, 5000));

      let [row] = (await adapter.execute(
        `SELECT status FROM jobs WHERE id = $1`,
        { bind: [job.id] },
      )) as unknown as { status: string }[];
      assert.strictEqual(
        row.status,
        'unfulfilled',
        'still running 5s into a 2s deadline, because it kept reporting progress',
      );

      releaseHandler();
      assert.deepEqual(
        await job.done,
        { survived: true },
        'and it completes normally',
      );
    });

    test('a job that goes quiet still loses its worker at the deadline', async function (assert) {
      // The other half of the contract: a deadline that only ever extends
      // would let a wedged handler hold a worker forever.
      let releaseHandler!: () => void;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register('silent-job', async () => {
          resolveStarted();
          await new Promise<void>((res) => (releaseHandler = res));
          return { late: true };
        });
      });

      let job = await publisher.publish<{ late: boolean }>({
        jobType: 'silent-job',
        concurrencyGroup: 'silent-group',
        timeout: 600, // clamped to 2s
        args: 1,
      });
      await handlerStarted;

      await assert.rejects(
        job.done,
        /Timed-out after 2s/,
        'a job reporting nothing is cut off at its deadline',
      );
      releaseHandler();
    });

    test('a job cancelled while it runs gives up its worker', async function (assert) {
      // Deleting a realm cancels its running jobs in the database without
      // stopping their handlers. A handler that keeps reporting progress never
      // reaches its deadline, so without a status check the one worker would
      // stay on the cancelled job, and the job behind it would never start.
      let releaseHandler!: () => void;
      let reservationSeen!: number;
      let heartbeats: ReturnType<typeof setInterval> | undefined;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register(
          'cancelled-job',
          async (args: { jobInfo?: { reservationId: number } }) => {
            reservationSeen = args.jobInfo!.reservationId;
            heartbeats = setInterval(() => heartbeatJob(reservationSeen), 200);
            resolveStarted();
            await new Promise<void>((res) => (releaseHandler = res));
            return { late: true };
          },
        );
      });
      runner.register('next-job', async () => ({ ran: true }));

      try {
        let cancelled = await publisher.publish<{ late: boolean }>({
          jobType: 'cancelled-job',
          concurrencyGroup: 'cancelled-group',
          timeout: 600, // clamped to 2s, which the heartbeats keep re-arming
          args: { n: 1 },
        });
        await handlerStarted;
        let next = await publisher.publish<{ ran: boolean }>({
          jobType: 'next-job',
          concurrencyGroup: 'next-group',
          timeout: 600,
          args: { n: 2 },
        });

        // Past its 2 s deadline: the heartbeats are what keep it running.
        await new Promise((res) => setTimeout(res, 3000));
        let [running] = (await adapter.execute(
          `SELECT status FROM jobs WHERE id = $1`,
          { bind: [cancelled.id] },
        )) as { status: string }[];
        assert.strictEqual(
          running.status,
          'unfulfilled',
          'a handler that reports progress keeps its job past the deadline',
        );

        await forceCancelJobById(adapter, String(cancelled.id));
        await assert.rejects(
          cancelled.done,
          (e: { message?: string }) =>
            e?.message === 'User initiated job cancellation',
          'the cancelled job answers its waiter',
        );

        let started = Date.now();
        assert.deepEqual(
          await next.done,
          { ran: true },
          'the job queued behind the cancelled one runs',
        );
        assert.ok(
          Date.now() - started < 10_000,
          `the worker let go of the cancelled job within a few status checks (took ${Date.now() - started}ms)`,
        );
        assert.false(
          jobHeartbeatRegistered(reservationSeen),
          'the cancelled job stops being tracked',
        );
        assert.true(
          jobReleased(reservationSeen),
          'the still-running handler is told it was released',
        );
        // The next job runs on the same worker, so the cancelled job's own
        // verdict was already written when the next one finished.
        let [row] = (await adapter.execute(
          `SELECT status, result FROM jobs WHERE id = $1`,
          { bind: [cancelled.id] },
        )) as { status: string; result: { message?: string } }[];
        assert.deepEqual(
          { status: row.status, message: row.result?.message },
          { status: 'rejected', message: 'User initiated job cancellation' },
          "the cancel's verdict stays on the row after the worker lets go",
        );
      } finally {
        clearInterval(heartbeats);
        releaseHandler?.();
      }
      // Once the released handler settles, nothing remembers it.
      await new Promise((res) => setTimeout(res, 0));
      assert.false(
        jobReleased(reservationSeen),
        'a released handler is forgotten once it settles',
      );
    });

    test('a job cut off at its deadline stops being tracked', async function (assert) {
      // The deadline exists for a handler that never settles, so cleanup hung
      // off the handler would never run in the one case that needs it: the
      // registry would keep the callback and its closures for every wedged
      // job, and late progress from an abandoned handler would keep arming
      // timers nobody is waiting on.
      let releaseHandler!: () => void;
      let reservationSeen!: number;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register(
          'abandoned-job',
          async (args: { jobInfo?: { reservationId: number } }) => {
            reservationSeen = args.jobInfo!.reservationId;
            resolveStarted();
            await new Promise<void>((res) => (releaseHandler = res));
            return { late: true };
          },
        );
      });

      let job = await publisher.publish<{ late: boolean }>({
        jobType: 'abandoned-job',
        concurrencyGroup: 'abandoned-group',
        timeout: 600, // clamped to 2s
        args: { n: 1 },
      });
      await handlerStarted;
      await assert.rejects(job.done, /Timed-out after 2s/);

      // The handler is still running — exactly the state the leak lived in.
      // A heartbeat from it must find nothing registered.
      assert.strictEqual(
        heartbeatJob(reservationSeen),
        undefined,
        'a heartbeat for a cut-off job is a no-op rather than re-arming a timer',
      );
      assert.false(
        jobHeartbeatRegistered(reservationSeen),
        'the registry does not retain the callback for a job that timed out',
      );
      releaseHandler();
    });

    test('a phase that waits rather than renders still counts as progress', async function (assert) {
      // The contract this file pins is "bounded by silence, not by elapsed
      // time". A phase that makes real progress while emitting no per-file
      // events has to say so itself, or the job is cut off in exactly the case
      // the contract exists for — the prerender pass's wait for its spawning
      // generation is one such phase, and its own ceiling equals the deadline
      // an incremental-spawned pass is given.
      let beats = 0;
      let releaseHandler!: () => void;
      let handlerStarted = new Promise<void>((resolveStarted) => {
        runner.register(
          'waiting-phase-job',
          async (args: { jobInfo?: { reservationId: number } }) => {
            resolveStarted();
            // Stands in for a poll loop: no work reported, but alive and
            // bounded elsewhere.
            let polling = setInterval(() => {
              beats++;
              heartbeatJob(args.jobInfo?.reservationId);
            }, 250);
            try {
              await new Promise<void>((res) => (releaseHandler = res));
            } finally {
              clearInterval(polling);
            }
            return { waited: true };
          },
        );
      });

      let job = await publisher.publish<{ waited: boolean }>({
        jobType: 'waiting-phase-job',
        concurrencyGroup: 'waiting-phase-group',
        timeout: 600, // clamped to the runner's maxTimeoutSec: 2
        args: { n: 1 },
      });
      await handlerStarted;
      await new Promise((res) => setTimeout(res, 5000));

      assert.true(beats > 0, 'the waiting phase reported progress');
      let [row] = (await adapter.execute(
        `SELECT status FROM jobs WHERE id = $1`,
        { bind: [job.id] },
      )) as unknown as { status: string }[];
      assert.strictEqual(
        row.status,
        'unfulfilled',
        'a job that only waits, but says so, keeps its worker past the deadline',
      );

      releaseHandler();
      assert.deepEqual(await job.done, { waited: true });
    });

    test('coalesce does not join pending jobs that already have an active reservation', async function (assert) {
      await runner.destroy();

      let existingJob = await publisher.publish<number>({
        jobType: 'reserved-candidate',
        concurrencyGroup: 'reserved-group',
        timeout: 30,
        args: 1,
      });

      await adapter.execute(
        `INSERT INTO job_reservations (job_id, locked_until, worker_id)
         VALUES ($1, NOW() + INTERVAL '30 seconds', 'test-worker')`,
        { bind: [existingJob.id] },
      );

      let seenCandidateIds: number[] | undefined;
      registerQueueJobDefinition({
        jobType: 'reserved-candidate',
        coalesce: ({ incoming, candidates }: QueueCoalesceContext) => {
          seenCandidateIds = candidates.map((candidate) => candidate.id);
          let candidate = candidates[0];
          if (!candidate) {
            return { type: 'insert', job: incoming } as const;
          }
          return { type: 'join', jobId: candidate.id } as const;
        },
      });
      let joinedJob = await publisher.publish<number>({
        jobType: 'reserved-candidate',
        concurrencyGroup: 'reserved-group',
        timeout: 30,
        args: 2,
      });

      assert.deepEqual(
        seenCandidateIds,
        [],
        'reserved pending job is excluded from coalesce candidates',
      );
      assert.notStrictEqual(
        joinedJob.id,
        existingJob.id,
        'coalesce inserts a new canonical job instead of joining reserved job',
      );
    });

    test('coalesce does not join a currently running job in same concurrency group', async function (assert) {
      let started = new Deferred<void>();
      let release = new Deferred<void>();
      runner.register('blocking-job', async (arg: number) => {
        started.fulfill();
        await release.promise;
        return arg;
      });

      let runningJob = await publisher.publish<number>({
        jobType: 'blocking-job',
        concurrencyGroup: 'running-group',
        timeout: 30,
        args: 1,
      });
      await started.promise;

      registerQueueJobDefinition({
        jobType: 'blocking-job',
        coalesce: ({ incoming, candidates }: QueueCoalesceContext) => {
          let candidate = candidates[0];
          if (!candidate) {
            return { type: 'insert', job: incoming } as const;
          }
          return { type: 'join', jobId: candidate.id } as const;
        },
      });
      let coalescedJob = await publisher.publish<number>({
        jobType: 'blocking-job',
        concurrencyGroup: 'running-group',
        timeout: 30,
        args: 2,
      });

      assert.notStrictEqual(
        coalescedJob.id,
        runningJob.id,
        'coalesce does not join currently running/reserved job',
      );

      release.fulfill();
      let [runningResult, coalescedResult] = await Promise.all([
        runningJob.done,
        coalescedJob.done,
      ]);
      assert.strictEqual(runningResult, 1, 'running job result preserved');
      assert.strictEqual(
        coalescedResult,
        2,
        'newly inserted coalesced job result preserved',
      );
    });

    test('concurrent coalesce attempts converge to one canonical pending job', async function (assert) {
      await runner.destroy();

      registerQueueJobDefinition({
        jobType: 'coalesce-target',
        coalesce: ({ incoming, candidates }: QueueCoalesceContext) => {
          let candidate = candidates[0];
          if (!candidate) {
            return { type: 'insert', job: incoming } as const;
          }
          return { type: 'join', jobId: candidate.id } as const;
        },
      });

      let jobs = await Promise.all(
        [...new Array(20)].map((_, index) =>
          publisher.publish<number>({
            jobType: 'coalesce-target',
            concurrencyGroup: 'coalesce-convergence-group',
            timeout: 30,
            args: index,
          }),
        ),
      );

      let uniqueJobIds = [...new Set(jobs.map((job) => job.id))];
      assert.strictEqual(
        uniqueJobIds.length,
        1,
        'all concurrent coalesce calls converge to one canonical job id',
      );

      let rows = (await adapter.execute(
        `SELECT id
         FROM jobs
         WHERE concurrency_group='coalesce-convergence-group'
           AND status='unfulfilled'`,
      )) as { id: number }[];
      assert.strictEqual(
        rows.length,
        1,
        'only one pending job row exists for the converged coalesce group',
      );
    });

    module('run-command coalesce', function () {
      const realmURL = 'http://localhost:4201/openrouter/';
      const dedupedArgs = {
        realmURL,
        realmUsername: 'openrouter_realm',
        runAs: 'openrouter_realm',
        command:
          '@cardstack/boxel-host/commands/sync-openrouter-models/default',
        commandInput: { realmIdentifier: realmURL },
        dedupeKey: `sync-openrouter-models:${realmURL}`,
      };
      function publishRunCommand(args: PgPrimitive) {
        return publisher.publish<{ status: string }>({
          jobType: 'run-command',
          concurrencyGroup: `command:${realmURL}`,
          timeout: 300,
          priority: 1,
          args,
        });
      }
      async function pendingRowCount() {
        let rows = (await adapter.execute(
          `SELECT id
           FROM jobs
           WHERE concurrency_group=$1
             AND status='unfulfilled'`,
          { bind: [`command:${realmURL}`] },
        )) as { id: number }[];
        return rows.length;
      }

      test('a keyed enqueue joins a pending twin with identical args', async function (assert) {
        await runner.destroy();

        let first = await publishRunCommand(dedupedArgs);
        // Same invocation, same key, different property order — the twin
        // check is structural, not textual.
        let twin = await publishRunCommand({
          dedupeKey: dedupedArgs.dedupeKey,
          commandInput: { realmIdentifier: realmURL },
          command: dedupedArgs.command,
          runAs: dedupedArgs.runAs,
          realmUsername: dedupedArgs.realmUsername,
          realmURL,
        });
        let differentInput = await publishRunCommand({
          ...dedupedArgs,
          commandInput: { realmIdentifier: 'http://localhost:4201/other/' },
        });

        assert.strictEqual(
          twin.id,
          first.id,
          'an identical keyed invocation joins the pending job',
        );
        assert.notStrictEqual(
          differentInput.id,
          first.id,
          'a keyed invocation with different args gets its own job',
        );
        assert.strictEqual(
          await pendingRowCount(),
          2,
          'two distinct invocations leave two pending rows, the twin adds none',
        );
      });

      test('a job queued without realms is the twin of one whose realms is null, and not of one that names realms', async function (assert) {
        await runner.destroy();

        let first = await publishRunCommand(dedupedArgs);
        let twin = await publishRunCommand({ ...dedupedArgs, realms: null });
        let namingRealms = await publishRunCommand({
          ...dedupedArgs,
          realms: ['http://localhost:4201/other/'],
        });

        assert.strictEqual(
          twin.id,
          first.id,
          'a null realms names no further realm, as an absent one does',
        );
        assert.notStrictEqual(
          namingRealms.id,
          first.id,
          'an invocation naming realms gets its own job',
        );
      });

      test('an enqueue without a dedupeKey never joins, even when args are identical', async function (assert) {
        await runner.destroy();

        let plainArgs = { ...dedupedArgs, dedupeKey: null };
        let first = await publishRunCommand(plainArgs);
        let second = await publishRunCommand({ ...plainArgs });

        assert.notStrictEqual(
          second.id,
          first.id,
          'identical unkeyed run-command requests are two executions',
        );
        assert.strictEqual(
          await pendingRowCount(),
          2,
          'both unkeyed requests are pending as separate jobs',
        );
      });

      test('a keyed enqueue joins an in-flight twin and shares its result', async function (assert) {
        let started = new Deferred<void>();
        let release = new Deferred<void>();
        let executions = 0;
        runner.register('run-command', async () => {
          executions++;
          started.fulfill();
          await release.promise;
          return { status: 'synced' };
        });

        let running = await publishRunCommand(dedupedArgs);
        await started.promise;

        let lateTwin = await publishRunCommand({ ...dedupedArgs });
        assert.strictEqual(
          lateTwin.id,
          running.id,
          'a keyed twin published after the job was claimed joins it',
        );

        release.fulfill();
        let [runningResult, twinResult] = await Promise.all([
          running.done,
          lateTwin.done,
        ]);
        assert.deepEqual(runningResult, { status: 'synced' });
        assert.deepEqual(
          twinResult,
          { status: 'synced' },
          'the late twin receives the single execution result',
        );
        assert.strictEqual(executions, 1, 'the command ran exactly once');
      });
    });

    test('incremental coalesce merges mixed operations and persists per-caller metadata', async function (assert) {
      await runner.destroy();

      let realmURL = 'http://example.com/coalesced/';
      let first = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [
            { url: `${realmURL}a`, operation: 'update' },
            { url: `${realmURL}b`, operation: 'update' },
          ],
        },
      });
      let second = await publishIncrementalIndexJob({
        clientRequestId: 'request-2',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [
            { url: `${realmURL}b`, operation: 'delete' },
            { url: `${realmURL}c`, operation: 'update' },
          ],
        },
      });

      assert.strictEqual(
        first.id,
        second.id,
        'incremental enqueues coalesce onto one canonical pending job',
      );

      let [row] = (await adapter.execute(
        `SELECT job_type, args
         FROM jobs
         WHERE id = $1`,
        { bind: [first.id] },
      )) as {
        job_type: string;
        args: {
          changes: { url: string; operation: 'update' | 'delete' }[];
          coalescedCallers: {
            waiterId: string;
            clientRequestId: string | null;
          }[];
        };
      }[];
      assert.strictEqual(row.job_type, 'incremental-index');

      let operationByUrl = new Map(
        row.args.changes.map((change) => [change.url, change.operation]),
      );
      assert.deepEqual(
        [...operationByUrl.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        [
          [`${realmURL}a`, 'update'],
          [`${realmURL}b`, 'delete'],
          [`${realmURL}c`, 'update'],
        ],
        'changes are unioned and delete dominates update for duplicate URL',
      );
      assert.deepEqual(
        row.args.coalescedCallers
          .map((caller) => caller.clientRequestId)
          .sort(),
        ['request-1', 'request-2'],
        'canonical job args persist coalesced per-caller request metadata',
      );
    });

    test('from-scratch dedup: a duplicate publish for an in-flight from-scratch attaches as a late waiter', async function (assert) {
      // From-scratch reindex is the maximal indexing operation for a
      // realm: any same-realm from-scratch already running subsumes a
      // second concurrent from-scratch by definition. A worker
      // claiming the first publish before the second arrives must not
      // force a second canonical row, because the second caller's
      // result is already covered by what the in-flight job will
      // produce.
      await runner.destroy();
      let realmURL = 'http://example.com/from-scratch-in-flight-dedup/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'from-scratch-in-flight-worker',
      });
      worker.register('from-scratch-index', async () => {
        started.fulfill();
        await release.promise;
        return {
          invalidations: [],
          ignoreData: {},
          stats: {
            instancesIndexed: 0,
            filesIndexed: 0,
            instanceErrors: 0,
            fileErrors: 0,
            totalIndexEntries: 0,
          },
        };
      });

      try {
        await worker.start();

        let first = await publishFromScratchIndexJob({
          priority: 0,
          args: {
            realmURL,
            realmUsername: 'owner',
          },
        });
        // Wait for the worker to actually claim the job — that moves
        // the row from `candidates` to `inFlightCandidates`, which is
        // the precondition for the pending-candidate path to miss and
        // the in-flight fallback to fire.
        await started.promise;

        let second = await publishFromScratchIndexJob({
          priority: userInitiatedPriority,
          args: {
            realmURL,
            realmUsername: 'owner',
          },
        });

        assert.strictEqual(
          first.id,
          second.id,
          'duplicate publish reuses the in-flight job id instead of creating a new row',
        );

        let rows = (await adapter.execute(
          `SELECT id
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number }[];
        assert.strictEqual(
          rows.length,
          1,
          'only one from-scratch-index row exists; duplicate did not enqueue a second job',
        );

        release.fulfill();
        await Promise.all([first.done, second.done]);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('from-scratch dedup: a clearLastModified publish does NOT attach to an in-flight from-scratch', async function (assert) {
      // A clearLastModified publish has already nulled
      // boxel_index.last_modified for the realm so the next from-scratch
      // pass re-renders every row. An already-running from-scratch read
      // its mtimes snapshot before that clear, so joining the running
      // job would let the caller observe a successful job that did NOT
      // re-render the swapped files (e.g. a publish-realm caller would
      // return ok despite never having indexed the new content).
      await runner.destroy();
      let realmURL = 'http://example.com/from-scratch-clear-last-modified/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'from-scratch-clear-worker',
      });
      worker.register('from-scratch-index', async () => {
        started.fulfill();
        await release.promise;
        return {
          invalidations: [],
          ignoreData: {},
          stats: {
            instancesIndexed: 0,
            filesIndexed: 0,
            instanceErrors: 0,
            fileErrors: 0,
            totalIndexEntries: 0,
          },
        };
      });

      try {
        await worker.start();

        let first = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner' },
        });
        await started.promise;

        // Second publish flags clearLastModified — must not coalesce
        // onto the running first job.
        let second = await publishFromScratchIndexJob({
          priority: userInitiatedPriority,
          args: {
            realmURL,
            realmUsername: 'owner',
            clearLastModified: true,
          },
        });

        assert.notStrictEqual(
          first.id,
          second.id,
          'clearLastModified publish does not attach to the in-flight job',
        );

        let rows = (await adapter.execute(
          `SELECT id, status
             FROM jobs
             WHERE concurrency_group = $1
             ORDER BY id`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number; status: string }[];
        assert.strictEqual(
          rows.length,
          2,
          'a fresh row is inserted for the clearLastModified publish',
        );

        release.fulfill();
        await Promise.all([first.done, second.done]);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('from-scratch dedup: a realm publish does NOT attach to an in-flight from-scratch', async function (assert) {
      // A realm publish enqueues its pass after it swaps in new files. An
      // already-running from-scratch may have read the file mtimes before
      // that swap, so joining it would let the publish observe a successful
      // job that never indexed the new files.
      await runner.destroy();
      let realmURL = 'http://example.com/from-scratch-realm-publish/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'from-scratch-realm-publish-worker',
      });
      worker.register('from-scratch-index', async () => {
        started.fulfill();
        await release.promise;
        return {
          invalidations: [],
          ignoreData: {},
          stats: {
            instancesIndexed: 0,
            filesIndexed: 0,
            instanceErrors: 0,
            fileErrors: 0,
            totalIndexEntries: 0,
          },
        };
      });

      try {
        await worker.start();

        let first = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner' },
        });
        await started.promise;

        let second = await publishFromScratchIndexJob({
          priority: userInitiatedPriority,
          args: {
            realmURL,
            realmUsername: 'owner',
            awaitedByPublish: true,
          },
        });

        assert.notStrictEqual(
          first.id,
          second.id,
          'realm publish does not attach to the in-flight job',
        );

        release.fulfill();
        await Promise.all([first.done, second.done]);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('from-scratch dedup: a pass that asks for a fresh pass does NOT attach to an in-flight from-scratch', async function (assert) {
      // The caller changed something a pass reads only when it starts (a
      // row's modified time, whether the realm has a host URL). The running
      // pass read it before the change.
      await runner.destroy();
      let realmURL = 'http://example.com/from-scratch-fresh-pass/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'from-scratch-fresh-pass-worker',
      });
      worker.register('from-scratch-index', async () => {
        started.fulfill();
        await release.promise;
        return {
          invalidations: [],
          ignoreData: {},
          stats: {
            instancesIndexed: 0,
            filesIndexed: 0,
            instanceErrors: 0,
            fileErrors: 0,
            totalIndexEntries: 0,
          },
        };
      });

      try {
        await worker.start();

        let first = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner', realmEvents: false },
        });
        await started.promise;

        let second = await publishFromScratchIndexJob({
          priority: userInitiatedPriority,
          args: {
            realmURL,
            realmUsername: 'owner',
            realmEvents: false,
            freshPass: true,
          },
        });

        assert.notStrictEqual(
          first.id,
          second.id,
          'a pass that asks for a fresh pass does not attach to the in-flight job',
        );

        release.fulfill();
        await Promise.all([first.done, second.done]);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('from-scratch dedup: a pass that announces does not attach to a running pass that announces nothing', async function (assert) {
      // A running job's args can no longer change, so a publish attaching to
      // a silent pass would never have its pass announced.
      await runner.destroy();
      let realmURL = 'http://example.com/from-scratch-in-flight-silent/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'from-scratch-in-flight-silent-worker',
      });
      worker.register('from-scratch-index', async () => {
        started.fulfill();
        await release.promise;
        return {
          invalidations: [],
          ignoreData: {},
          stats: {
            instancesIndexed: 0,
            filesIndexed: 0,
            instanceErrors: 0,
            fileErrors: 0,
            totalIndexEntries: 0,
          },
        };
      });

      try {
        await worker.start();
        let running = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner', realmEvents: false },
        });
        await started.promise;

        let silent = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner', realmEvents: false },
        });
        assert.strictEqual(
          silent.id,
          running.id,
          'a pass that announces nothing attaches to the running pass',
        );

        let announcing = await publishFromScratchIndexJob({
          priority: 0,
          args: { realmURL, realmUsername: 'owner' },
        });
        assert.notStrictEqual(
          announcing.id,
          running.id,
          'a pass that announces waits for a pass that will announce it',
        );
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('from-scratch coalesce: the merged pass announces when either pass does', async function (assert) {
      await runner.destroy();
      let pendingArgs = async (realmURL: string) => {
        let rows = (await adapter.execute(
          `SELECT args FROM jobs
           WHERE job_type = 'from-scratch-index'
             AND concurrency_group = $1
             AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { args: { realmEvents?: boolean } }[];
        assert.strictEqual(rows.length, 1, `one pending pass for ${realmURL}`);
        return rows[0].args;
      };

      let mixedRealm = 'http://example.com/from-scratch-merge-mixed/';
      let silentThenAnnouncing = await publishFromScratchIndexJob({
        priority: 0,
        args: {
          realmURL: mixedRealm,
          realmUsername: 'owner',
          realmEvents: false,
        },
      });
      let announcingJoin = await publishFromScratchIndexJob({
        priority: 0,
        args: { realmURL: mixedRealm, realmUsername: 'owner' },
      });
      assert.strictEqual(announcingJoin.id, silentThenAnnouncing.id);
      assert.notStrictEqual(
        (await pendingArgs(mixedRealm)).realmEvents,
        false,
        'a silent pass joined by one that announces announces',
      );

      let silentRealm = 'http://example.com/from-scratch-merge-silent/';
      let firstSilent = await publishFromScratchIndexJob({
        priority: 0,
        args: {
          realmURL: silentRealm,
          realmUsername: 'owner',
          realmEvents: false,
        },
      });
      let secondSilent = await publishFromScratchIndexJob({
        priority: 0,
        args: {
          realmURL: silentRealm,
          realmUsername: 'owner',
          realmEvents: false,
        },
      });
      assert.strictEqual(secondSilent.id, firstSilent.id);
      assert.false(
        (await pendingArgs(silentRealm)).realmEvents,
        'two silent passes merge into a silent pass',
      );
    });

    test('a coalesce join records when it raises the pending job priority', async function (assert) {
      await runner.destroy();
      let realmURL = 'http://example.com/priority-raised-at/';
      let pendingRow = async () => {
        let rows = (await adapter.execute(
          `SELECT priority, priority_raised_at FROM jobs
           WHERE job_type = 'from-scratch-index'
             AND concurrency_group = $1
             AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { priority: number; priority_raised_at: string | null }[];
        assert.strictEqual(rows.length, 1, 'one pending pass');
        return rows[0];
      };

      let sweepJob = await publishFromScratchIndexJob({
        priority: systemInitiatedPriority,
        args: { realmURL, realmUsername: 'owner' },
      });
      assert.strictEqual(
        (await pendingRow()).priority_raised_at,
        null,
        'a new job has no raise time',
      );

      let sameTierJoin = await publishFromScratchIndexJob({
        priority: systemInitiatedPriority,
        args: { realmURL, realmUsername: 'owner' },
      });
      assert.strictEqual(sameTierJoin.id, sweepJob.id);
      assert.strictEqual(
        (await pendingRow()).priority_raised_at,
        null,
        'a join at the same priority records no raise time',
      );

      let userJoin = await publishFromScratchIndexJob({
        priority: userInitiatedPriority,
        args: { realmURL, realmUsername: 'owner' },
      });
      assert.strictEqual(userJoin.id, sweepJob.id);
      let raised = await pendingRow();
      assert.strictEqual(raised.priority, userInitiatedPriority);
      assert.notStrictEqual(
        raised.priority_raised_at,
        null,
        'a join that raises the priority records when',
      );

      let lowerJoin = await publishFromScratchIndexJob({
        priority: systemInitiatedPriority,
        args: { realmURL, realmUsername: 'owner' },
      });
      assert.strictEqual(lowerJoin.id, sweepJob.id);
      let afterLowerJoin = await pendingRow();
      assert.strictEqual(afterLowerJoin.priority, userInitiatedPriority);
      assert.strictEqual(
        String(afterLowerJoin.priority_raised_at),
        String(raised.priority_raised_at),
        'a join at a lower priority keeps the earlier raise time',
      );
    });
    test('the claim log reports the wait since a raise only for a raised job', function (assert) {
      assert.strictEqual(
        describeQueueWait('1500', null, systemInitiatedPriority),
        '1500ms in queue',
        'a job never raised logs its wait as before',
      );
      assert.strictEqual(
        describeQueueWait('7200000', '3000', userInitiatedPriority),
        `7200000ms in queue (3000ms since its priority was raised to ${userInitiatedPriority})`,
        'a raised job also logs its wait at its new priority',
      );
      assert.strictEqual(
        describeQueueWait(null, 0, userInitiatedPriority),
        `an unknown wait in queue (0ms since its priority was raised to ${userInitiatedPriority})`,
        'a raise just now is still reported, and a missing wait is not read as 0',
      );
    });

    test('from-scratch does not coalesce onto pending incremental in same group', async function (assert) {
      await runner.destroy();

      let realmURL = 'http://example.com/no-mixed-coalesce/';
      let incremental = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}a`, operation: 'update' }],
        },
      });
      let fromScratch = await publishFromScratchIndexJob({
        priority: 123,
        args: {
          realmURL,
          realmUsername: 'owner',
        },
      });

      assert.notStrictEqual(
        fromScratch.id,
        incremental.id,
        'mixed job types do not share canonical rows',
      );

      let rows = (await adapter.execute(
        `SELECT job_type
         FROM jobs
         WHERE concurrency_group = $1
           AND status = 'unfulfilled'
         ORDER BY created_at, id`,
        { bind: [`indexing:${realmURL}`] },
      )) as { job_type: string }[];
      assert.deepEqual(
        rows.map((row) => row.job_type),
        ['incremental-index', 'from-scratch-index'],
        'both pending rows are retained when job types differ',
      );
    });

    test('coalesced incremental waiters each receive their own clientRequestId in done payload', async function (assert) {
      await runner.destroy();

      let realmURL = 'http://example.com/done-shape/';
      let first = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}a`, operation: 'update' }],
        },
      });
      let second = await publishIncrementalIndexJob({
        clientRequestId: 'request-2',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}b`, operation: 'delete' }],
        },
      });

      let worker = new PgQueueRunner({ adapter, workerId: 'coalesce-worker' });
      try {
        worker.register(
          'incremental-index',
          async (args: { changes: { url: string }[] }) => ({
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          }),
        );
        await worker.start();
        let [firstResult, secondResult] = await Promise.all([
          first.done,
          second.done,
        ]);

        assert.strictEqual(firstResult.clientRequestId, 'request-1');
        assert.strictEqual(secondResult.clientRequestId, 'request-2');
        assert.deepEqual(
          firstResult.invalidations.sort(),
          secondResult.invalidations.sort(),
          'coalesced waiters share canonical execution result payload',
        );
      } finally {
        await worker.destroy();
      }
    });

    test('incremental dedup: a duplicate publish for an in-flight job attaches as a late waiter', async function (assert) {
      // Closes the staging-observed race where the PATCH-path enqueue
      // gets claimed by the worker before the file-watcher echo can
      // pre-claim coalesce. Without dedup, a second 'incremental-index'
      // row is inserted for the same change set and the worker runs the
      // same indexing pass twice. With dedup, the second publish reuses
      // the running job's id and registers a late waiter.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-dedup-identical/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-dedup-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          started.fulfill();
          await release.promise;
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let first = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });
        // Wait for the worker to actually claim and start running the
        // job before publishing the duplicate, otherwise we'd be testing
        // pre-claim coalesce instead.
        await started.promise;

        let second = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });

        assert.strictEqual(
          first.id,
          second.id,
          'duplicate publish reuses the in-flight job id instead of creating a new row',
        );

        let rows = (await adapter.execute(
          `SELECT id
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number }[];
        assert.strictEqual(
          rows.length,
          1,
          'only one incremental-index row exists; duplicate did not enqueue a second job',
        );

        release.fulfill();
        let [firstResult, secondResult] = await Promise.all([
          first.done,
          second.done,
        ]);
        assert.strictEqual(firstResult.clientRequestId, 'request-1');
        assert.strictEqual(secondResult.clientRequestId, 'request-2');
        assert.deepEqual(firstResult.invalidations, [`${realmURL}a`]);
        assert.deepEqual(secondResult.invalidations, [`${realmURL}a`]);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('incremental dedup: an incoming subset of the in-flight change set attaches as a late waiter', async function (assert) {
      // Subset case: in-flight job is processing [a,b] and a new publish
      // arrives for just [a]. The running indexing pass already covers
      // url a, so the new caller can reuse it.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-dedup-subset/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-dedup-subset-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          started.fulfill();
          await release.promise;
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let first = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [
              { url: `${realmURL}a`, operation: 'update' },
              { url: `${realmURL}b`, operation: 'update' },
            ],
          },
        });
        await started.promise;

        let second = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });

        assert.strictEqual(
          first.id,
          second.id,
          'subset publish reuses the in-flight job id',
        );

        let rows = (await adapter.execute(
          `SELECT id
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number }[];
        assert.strictEqual(rows.length, 1);

        release.fulfill();
        let [firstResult, secondResult] = await Promise.all([
          first.done,
          second.done,
        ]);
        assert.strictEqual(firstResult.clientRequestId, 'request-1');
        assert.strictEqual(secondResult.clientRequestId, 'request-2');
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('incremental dedup: incoming with a non-covered url enqueues a new job', async function (assert) {
      // The running job is not a superset, so the late publish must
      // enqueue its own job. Otherwise the new url would never be
      // indexed.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-dedup-different/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let invocations = 0;
      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-dedup-diff-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          invocations += 1;
          if (invocations === 1) {
            started.fulfill();
            await release.promise;
          }
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let first = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });
        await started.promise;

        let second = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}b`, operation: 'update' }],
          },
        });

        assert.notStrictEqual(
          first.id,
          second.id,
          'non-covered publish does not attach to the in-flight job',
        );

        let rows = (await adapter.execute(
          `SELECT id, args
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'
             ORDER BY id`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number; args: { changes: { url: string }[] } }[];
        assert.strictEqual(
          rows.length,
          2,
          'two distinct rows exist when the in-flight changes do not cover the incoming changes',
        );
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('incremental dedup: operation mismatch enqueues a new job even when urls match', async function (assert) {
      // An in-flight `update` on url X does not satisfy a new `delete`
      // on the same X — they are different operations and must run as
      // separate work.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-dedup-op-mismatch/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let invocations = 0;
      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-dedup-op-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          invocations += 1;
          if (invocations === 1) {
            started.fulfill();
            await release.promise;
          }
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let first = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });
        await started.promise;

        let second = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'delete' }],
          },
        });

        assert.notStrictEqual(
          first.id,
          second.id,
          'operation mismatch publish does not attach to the in-flight job',
        );

        let rows = (await adapter.execute(
          `SELECT id
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number }[];
        assert.strictEqual(rows.length, 2);
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('the row records every writer whose work a coalesced pass carries', async function (assert) {
      // What a gate in another replica reads to decide whether anything of its
      // own writer's is outstanding. A pass that merged two publishes is
      // indexing both writers' bytes, so recording only whoever got there
      // first would let the absorbed writer past a pass that has not indexed
      // its write yet.
      await runner.destroy();
      let realmURL = 'http://example.com/initiated-by-union/';
      let writer = '@writer:localhost';
      let someoneElse = '@someone-else:localhost';

      let first = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        initiatedBy: [writer],
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}a`, operation: 'update' }],
        },
      });
      let second = await publishIncrementalIndexJob({
        clientRequestId: 'request-2',
        initiatedBy: [someoneElse],
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}b`, operation: 'update' }],
        },
      });
      assert.strictEqual(
        first.id,
        second.id,
        'the two publishes coalesced onto one pending job',
      );

      let [row] = (await adapter.execute(
        `SELECT initiated_by FROM jobs WHERE id = $1`,
        { bind: [first.id] },
      )) as { initiated_by: string[] | null }[];
      assert.deepEqual(
        [...(row.initiated_by ?? [])].sort(),
        [someoneElse, writer].sort(),
        'both writers are on the row',
      );

      // A publish naming nobody adds nobody rather than emptying the set: an
      // untagged pass reads as the realm owner's, and a set emptied by one
      // would stop gating the writers already on it.
      let untagged = await publishIncrementalIndexJob({
        clientRequestId: 'request-3',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}c`, operation: 'update' }],
        },
      });
      assert.strictEqual(untagged.id, first.id);
      let [after] = (await adapter.execute(
        `SELECT initiated_by FROM jobs WHERE id = $1`,
        { bind: [first.id] },
      )) as { initiated_by: string[] | null }[];
      assert.deepEqual(
        [...(after.initiated_by ?? [])].sort(),
        [someoneElse, writer].sort(),
        'and the publish that named nobody left them there',
      );
    });

    test('a publish naming no writer leaves the row untagged', async function (assert) {
      // Null, not an empty set: the gate reads null as the realm owner's, and
      // an empty set would gate nobody at all.
      await runner.destroy();
      let realmURL = 'http://example.com/initiated-by-absent/';
      let job = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}a`, operation: 'update' }],
        },
      });
      let [row] = (await adapter.execute(
        `SELECT initiated_by FROM jobs WHERE id = $1`,
        { bind: [job.id] },
      )) as { initiated_by: string[] | null }[];
      assert.strictEqual(row.initiated_by, null);
    });

    test('incremental dedup: a publish that reads its own write does not attach to a running pass', async function (assert) {
      // A running pass reads each file it visits once, and it was claimed
      // before this publish existed — so it may have already read the bytes
      // this publish supersedes. Attaching a caller that is going to read the
      // index for these URLs would settle it against a version of its own card
      // that predates the write it just made. The echo this branch was built
      // for reads nothing afterwards and is unaffected; a card write does.
      //
      // The second publish is a bystander with the same change set and no
      // stake, which is what makes this about `readsOwnWrite` rather than
      // about the change sets: it attaches where the third one does not.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-reads-own-write/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-reads-own-write-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          started.fulfill();
          await release.promise;
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let running = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });
        await started.promise;

        let echo = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
          },
        });
        assert.strictEqual(
          echo.id,
          running.id,
          'a publish with no stake in the result still attaches to the running pass',
        );

        let writer = await publishIncrementalIndexJob({
          clientRequestId: 'request-3',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
            readsOwnWrite: true,
          },
        });
        assert.notStrictEqual(
          writer.id,
          running.id,
          'a publish that will read the index for these urls waits for a pass ' +
            'that started after its bytes landed',
        );

        // And the one behind it merges into that pending job rather than
        // inserting a second — which is what keeps a burst of saves to one
        // card at the two passes read-your-writes costs, not one per save.
        let nextWriter = await publishIncrementalIndexJob({
          clientRequestId: 'request-4',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a`, operation: 'update' }],
            readsOwnWrite: true,
          },
        });
        assert.strictEqual(
          nextWriter.id,
          writer.id,
          'the next writer merges into the pending job the first one inserted',
        );

        let rows = (await adapter.execute(
          `SELECT id
             FROM jobs
             WHERE concurrency_group = $1
               AND status = 'unfulfilled'`,
          { bind: [`indexing:${realmURL}`] },
        )) as { id: number }[];
        assert.strictEqual(
          rows.length,
          2,
          'one running pass and one pending pass, however many writers arrive',
        );
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    // A worker whose incremental pass for any URL named in `holds` runs until
    // the test fulfils that URL's deferred, and returns what the deferred
    // carries — a pass's result, or a handoff to another job. Every other
    // pass ends at once, reporting its changes as its invalidations.
    async function startIncrementalWorker(
      workerId: string,
      holds: Map<string, Deferred<unknown>> = new Map(),
      started: Map<string, Deferred<void>> = new Map(),
    ) {
      await runner.destroy();
      let worker = new PgQueueRunner({ adapter, workerId });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          let url = args.changes[0]?.url;
          let hold = url ? holds.get(url) : undefined;
          if (url) {
            started.get(url)?.fulfill();
          }
          if (hold) {
            return await hold.promise;
          }
          return passResult(args.changes.map((change) => change.url));
        },
      );
      await worker.start();
      return worker;
    }

    function passResult(invalidations: string[]) {
      return {
        invalidations,
        ignoreData: {},
        stats: {
          instancesIndexed: 0,
          filesIndexed: 0,
          instanceErrors: 0,
          fileErrors: 0,
          totalIndexEntries: 0,
        },
      };
    }

    function saveOf(realmURL: string, file: string, clientRequestId: string) {
      return publishIncrementalIndexJob({
        clientRequestId,
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}${file}`, operation: 'update' }],
          announcesOwnWrite: true,
        },
      });
    }

    test('handOff merges a running job only into the pending job the coalesce rule picks', async function (assert) {
      let realmURL = 'http://example.com/hand-off-target/';
      let otherRealmURL = 'http://example.com/hand-off-other-lane/';
      let release = new Deferred<unknown>();
      let started = new Deferred<void>();
      let worker = await startIncrementalWorker(
        'hand-off-target-worker',
        new Map([[`${realmURL}a.gts`, release]]),
        new Map([[`${realmURL}a.gts`, started]]),
      );
      try {
        let running = await saveOf(realmURL, 'a.gts', 'request-1');
        await started.promise;
        assert.false(
          await publisher.handOff!({ fromJobId: running.id, toJobId: 0 }),
          'nothing to merge into',
        );

        let queued = await saveOf(realmURL, 'a.gts', 'request-2');
        let otherLane = await publishIncrementalIndexJob({
          clientRequestId: 'request-3',
          args: {
            realmURL: otherRealmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${otherRealmURL}a.gts`, operation: 'update' }],
          },
        });
        assert.false(
          await publisher.handOff!({
            fromJobId: running.id,
            toJobId: otherLane.id,
          }),
          "a job outside the running job's lane is not one the rule picks",
        );

        await adapter.execute(
          `INSERT INTO job_reservations (job_id, locked_until, worker_id)
             VALUES ($1, now() + interval '60 seconds', 'another-worker')`,
          { bind: [queued.id] },
        );
        assert.false(
          await publisher.handOff!({
            fromJobId: running.id,
            toJobId: queued.id,
          }),
          'a queued job a worker has claimed takes no more work',
        );
        await adapter.execute(
          `DELETE FROM job_reservations WHERE job_id = $1`,
          { bind: [queued.id] },
        );

        assert.true(
          await publisher.handOff!({
            fromJobId: running.id,
            toJobId: queued.id,
          }),
          'the pending job behind the running one takes its work',
        );
        let [row] = (await adapter.execute(
          `SELECT args FROM jobs WHERE id = $1`,
          { bind: [queued.id] },
        )) as { args: Record<string, any> }[];
        assert.strictEqual(
          row.args.coalescedCallers.length,
          2,
          "the queued job carries the running job's caller",
        );
        assert.true(
          row.args.receivedHandOff,
          'the queued job is marked as having received a handoff',
        );
      } finally {
        release.fulfill(passResult([]));
        await worker.destroy();
      }
    });

    test('handOff refuses a job that is not running', async function (assert) {
      await runner.destroy();
      let realmURL = 'http://example.com/hand-off-not-running/';
      let otherRealmURL = 'http://example.com/hand-off-not-running-other/';
      let pending = await saveOf(realmURL, 'a.gts', 'request-1');
      let other = await saveOf(otherRealmURL, 'a.gts', 'request-2');
      assert.false(
        await publisher.handOff!({ fromJobId: pending.id, toJobId: other.id }),
        'a job no worker holds has no work in progress to hand off',
      );
    });

    test('the waiters of a handed-off job settle with the job it handed its work to', async function (assert) {
      let realmURL = 'http://example.com/hand-off-waiters/';
      let release = new Deferred<unknown>();
      let started = new Deferred<void>();
      let worker = await startIncrementalWorker(
        'hand-off-waiters-worker',
        new Map([[`${realmURL}a.gts`, release]]),
        new Map([[`${realmURL}a.gts`, started]]),
      );
      try {
        let running = await saveOf(realmURL, 'a.gts', 'request-1');
        await started.promise;
        // Behind the running job in its lane, so it runs after the running
        // job's handoff resolves it.
        let queued = await saveOf(realmURL, 'b.gts', 'request-2');
        release.fulfill(handedOffResult(queued.id));
        let result = await running.done;
        assert.deepEqual(
          result.invalidations,
          [`${realmURL}b.gts`],
          "the running job's caller settles with the queued job's pass",
        );
      } finally {
        await worker.destroy();
      }
    });

    test('a handed-off waiter settles with a successor that had already finished, across two handoffs', async function (assert) {
      let laneA = 'http://example.com/hand-off-chain-a/';
      let laneB = 'http://example.com/hand-off-chain-b/';
      let laneC = 'http://example.com/hand-off-chain-c/';
      let holdA = new Deferred<unknown>();
      let holdB = new Deferred<unknown>();
      let worker = await startIncrementalWorker(
        'hand-off-chain-worker',
        new Map([
          [`${laneA}a.gts`, holdA],
          [`${laneB}b.gts`, holdB],
        ]),
      );
      try {
        let last = await saveOf(laneC, 'c.gts', 'request-c');
        await last.done;
        let middle = await saveOf(laneB, 'b.gts', 'request-b');
        holdB.fulfill(handedOffResult(last.id));
        await middle.done;
        let first = await saveOf(laneA, 'a.gts', 'request-a');
        holdA.fulfill(handedOffResult(middle.id));
        let result = await first.done;
        assert.deepEqual(
          result.invalidations,
          [`${laneC}c.gts`],
          'the caller follows both handoffs to the pass that ran',
        );
      } finally {
        await worker.destroy();
      }
    });

    test('incremental dedup: a publish that changed the files it names does not attach to a running pass', async function (assert) {
      // The running pass may have read these files before the change, so
      // settling the publish with it would leave the index built from the
      // bytes the change replaced. The publish queues a pass of its own even
      // though its caller reads nothing back; an echo of a change already on
      // disk still attaches.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-own-write/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-own-write-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          started.fulfill();
          await release.promise;
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );

      try {
        await worker.start();

        let running = await publishIncrementalIndexJob({
          clientRequestId: 'request-1',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a.gts`, operation: 'update' }],
          },
        });
        await started.promise;

        let echo = await publishIncrementalIndexJob({
          clientRequestId: 'request-2',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a.gts`, operation: 'update' }],
          },
        });
        assert.strictEqual(
          echo.id,
          running.id,
          'an echo of a change already on disk attaches to the running pass',
        );

        let save = await publishIncrementalIndexJob({
          clientRequestId: 'request-3',
          args: {
            realmURL,
            realmUsername: 'owner',
            ignoreData: {},
            changes: [{ url: `${realmURL}a.gts`, operation: 'update' }],
            announcesOwnWrite: true,
          },
        });
        assert.notStrictEqual(
          save.id,
          running.id,
          'a save of new bytes queues a pass of its own',
        );
        let [row] = (await adapter.execute(
          `SELECT status, args->'announcesOwnWrite' AS announces
             FROM jobs WHERE id = $1`,
          { bind: [save.id] },
        )) as { status: string; announces: boolean }[];
        assert.strictEqual(row.status, 'unfulfilled', 'the queued pass waits');
        assert.true(row.announces, 'the queued pass records the save');
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('incremental dedup: a publish that announces does not attach to a running pass that announces nothing', async function (assert) {
      // A running job's args can no longer change, so a publish attaching to
      // a pass whose writes asked for no realm events would have the render
      // job that pass spawns render its cards without announcing them.
      await runner.destroy();
      let realmURL = 'http://example.com/in-flight-silent/';
      let started = new Deferred<void>();
      let release = new Deferred<void>();

      let worker = new PgQueueRunner({
        adapter,
        workerId: 'in-flight-silent-worker',
      });
      worker.register(
        'incremental-index',
        async (args: { changes: { url: string }[] }) => {
          started.fulfill();
          await release.promise;
          return {
            invalidations: args.changes.map((change) => change.url),
            ignoreData: {},
            stats: {
              instancesIndexed: 0,
              filesIndexed: 0,
              instanceErrors: 0,
              fileErrors: 0,
              totalIndexEntries: 0,
            },
          };
        },
      );
      let changeArgs = () => ({
        realmURL,
        realmUsername: 'owner',
        ignoreData: {},
        changes: [{ url: `${realmURL}a`, operation: 'update' as const }],
      });

      try {
        await worker.start();
        let running = await publishIncrementalIndexJob({
          clientRequestId: 'silent-1',
          args: changeArgs(),
          realmEvents: false,
        });
        await started.promise;

        let silent = await publishIncrementalIndexJob({
          clientRequestId: 'silent-2',
          args: changeArgs(),
          realmEvents: false,
        });
        assert.strictEqual(
          silent.id,
          running.id,
          'a publish that announces nothing attaches to the running pass',
        );

        let announcing = await publishIncrementalIndexJob({
          clientRequestId: 'announcing',
          args: changeArgs(),
        });
        assert.notStrictEqual(
          announcing.id,
          running.id,
          'a publish that announces waits for a pass that will announce it',
        );
      } finally {
        release.fulfill();
        await worker.destroy();
      }
    });

    test('incremental does not coalesce onto pending from-scratch in same group', async function (assert) {
      await runner.destroy();

      let realmURL = 'http://example.com/no-mixed-coalesce-reverse/';
      let fromScratch = await publishFromScratchIndexJob({
        priority: 123,
        args: {
          realmURL,
          realmUsername: 'owner',
        },
      });
      let incremental = await publishIncrementalIndexJob({
        clientRequestId: 'request-1',
        args: {
          realmURL,
          realmUsername: 'owner',
          ignoreData: {},
          changes: [{ url: `${realmURL}a`, operation: 'update' }],
        },
      });

      assert.notStrictEqual(
        incremental.id,
        fromScratch.id,
        'mixed job types do not share canonical rows regardless of enqueue order',
      );

      let rows = (await adapter.execute(
        `SELECT job_type
         FROM jobs
         WHERE concurrency_group = $1
           AND status = 'unfulfilled'
         ORDER BY created_at, id`,
        { bind: [`indexing:${realmURL}`] },
      )) as { job_type: string }[];
      assert.deepEqual(
        rows.map((row) => row.job_type),
        ['from-scratch-index', 'incremental-index'],
        'both pending rows are retained when types differ (reverse enqueue order)',
      );
    });

    module(
      'cross-instance coalesce for index-related job types',
      function (nestedHooks) {
        let publisher2: QueuePublisher;
        let adapter2: PgAdapter;

        nestedHooks.beforeEach(async function () {
          // simulate a second realm-server instance: a separate PgAdapter +
          // PgQueuePublisher pointed at the same database
          adapter2 = new PgAdapter();
          publisher2 = new PgQueuePublisher(adapter2);

          // ensure both adapters have live DB connections so concurrent
          // publishes have realistic timing (mirrors the existing
          // 'multiple queue clients' setup pattern below)
          await adapter.execute('select 1');
          await adapter2.execute('select 1');

          // stop the runner so jobs queue up and we can inspect the canonical
          // pending row(s) before any worker dequeues them
          await runner.destroy();
        });

        nestedHooks.afterEach(async function () {
          await publisher2.destroy();
          await adapter2.close();
        });

        test('full-reindex: concurrent enqueues from two instances coalesce into one canonical pending job and union realmUrls', async function (assert) {
          let [first, second] = await Promise.all([
            publisher.publish<void>({
              jobType: 'full-reindex',
              concurrencyGroup: 'full-reindex-group',
              timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
              priority: 0,
              args: { realmUrls: ['http://example.com/a/'] },
            }),
            publisher2.publish<void>({
              jobType: 'full-reindex',
              concurrencyGroup: 'full-reindex-group',
              timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
              priority: 0,
              args: {
                realmUrls: ['http://example.com/a/', 'http://example.com/b/'],
              },
            }),
          ]);

          assert.strictEqual(
            first.id,
            second.id,
            'two instances enqueueing full-reindex converge to one canonical job',
          );

          let rows = (await adapter.execute(
            `SELECT id, args
             FROM jobs
             WHERE job_type = 'full-reindex' AND status = 'unfulfilled'`,
          )) as { id: number; args: { realmUrls: string[] } }[];
          assert.strictEqual(
            rows.length,
            1,
            'only one pending full-reindex row exists after cross-instance coalesce',
          );
          assert.deepEqual(
            rows[0].args.realmUrls.slice().sort(),
            ['http://example.com/a/', 'http://example.com/b/'],
            "canonical job args contain the union of both instances' realmUrls",
          );
        });

        test('full-reindex: sweeps merge only with sweeps that make the same choice about announcing', async function (assert) {
          let publishSweep = (
            from: typeof publisher,
            realmUrl: string,
            realmEvents: boolean | undefined,
          ) =>
            from.publish<void>({
              jobType: 'full-reindex',
              concurrencyGroup: 'full-reindex-group',
              timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
              priority: 0,
              args: {
                realmUrls: [realmUrl],
                ...(realmEvents === undefined ? {} : { realmEvents }),
              },
            });
          let pendingSweeps = async () =>
            (await adapter.execute(
              `SELECT id, args FROM jobs
               WHERE job_type = 'full-reindex' AND status = 'unfulfilled'
               ORDER BY id`,
            )) as {
              id: number;
              args: { realmUrls: string[]; realmEvents?: boolean };
            }[];

          let silent = await publishSweep(
            publisher,
            'http://example.com/a/',
            false,
          );
          let secondSilent = await publishSweep(
            publisher2,
            'http://example.com/b/',
            false,
          );
          assert.strictEqual(
            secondSilent.id,
            silent.id,
            'two silent sweeps merge',
          );

          let announcing = await publishSweep(
            publisher2,
            'http://example.com/c/',
            undefined,
          );
          assert.notStrictEqual(
            announcing.id,
            silent.id,
            'a sweep that announces does not merge into a silent one',
          );

          let sweeps = await pendingSweeps();
          assert.deepEqual(
            sweeps.map(({ args }) => ({
              realmUrls: [...args.realmUrls].sort(),
              realmEvents: args.realmEvents,
            })),
            [
              {
                realmUrls: ['http://example.com/a/', 'http://example.com/b/'],
                realmEvents: false,
              },
              { realmUrls: ['http://example.com/c/'], realmEvents: undefined },
            ],
            "each sweep keeps its own realms' choice",
          );
        });
      },
    );

    test('abandons a job after the per-job reservation cap is hit', async function (assert) {
      // Simulates the staging stuck-job pattern: two prior workers each
      // claimed the job and died without finalizing the reservation. Both
      // reservations are expired (locked_until in the past) so the next
      // claim is eligible to grab the job — but the per-job reservation
      // count is already at the cap, so the runner abandons the job by
      // marking it 'rejected' with a diagnostic message. The handler
      // should never run.
      //
      // Destroy the beforeEach-spawned runner first so its 10s poller
      // can't race ahead of our DB seed and create a third reservation
      // before we've inserted the two orphans we want to test against.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      for (let workerId of ['dead-worker-A', 'dead-worker-B']) {
        await adapter.execute(
          `INSERT INTO job_reservations (job_id, worker_id, locked_until)
           VALUES ($1, $2, NOW() - INTERVAL '10 seconds')`,
          { bind: [jobId, workerId] },
        );
      }

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-abandon-cap',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      // PgQueueRunner.start() returns before the internal `LISTEN jobs`
      // subscription is guaranteed established. Give it a beat so the
      // first NOTIFY isn't lost; otherwise the first wake would have to
      // wait for the 10s poll fallback and the 5s assertion loop below
      // could miss it intermittently.
      await new Promise((r) => setTimeout(r, 250));
      // Wake the runner so it picks the job up immediately rather than
      // waiting for the 10s poll interval.
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let abandoned = false;
      let result: { status?: number; message?: string } | null = null;
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as {
          status: string;
          result: { status?: number; message?: string } | null;
        }[];
        if (rows[0].status === 'rejected') {
          abandoned = true;
          result = rows[0].result;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.true(abandoned, 'job was abandoned within timeout window');
      let messageMentionsAbandon = Boolean(
        result?.message?.includes('abandoned after 2 failed attempts'),
      );
      assert.true(
        messageMentionsAbandon,
        `job.result.message reports the abandon, got: ${result?.message}`,
      );
      assert.strictEqual(ranCount, 0, 'handler was never invoked');

      // No new reservation row was inserted past the existing two.
      let [{ count }] = (await adapter.execute(
        `SELECT COUNT(*)::int as count FROM job_reservations WHERE job_id = $1`,
        { bind: [jobId] },
      )) as unknown as { count: number }[];
      assert.strictEqual(count, 2, 'no new reservation was created');
    });

    test('cap counts only completed and still-open reservations', async function (assert) {
      // Even with N+1 prior reservations on the job, ones that closed
      // with `completion_reason = 'interrupted'` (deploy/SIGTERM/child
      // crash) must NOT count toward the cap. Otherwise a deploy during
      // a slow reindex burns attempts on jobs that are otherwise fine.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      // Three "interrupted" reservations — well past the cap of 2 — but
      // none of them count, so the job remains claimable.
      for (let workerId of [
        'sigterm-worker-A',
        'sigterm-worker-B',
        'sigterm-worker-C',
      ]) {
        await adapter.execute(
          `INSERT INTO job_reservations
            (job_id, worker_id, locked_until, completed_at, completion_reason)
           VALUES ($1, $2, NOW() - INTERVAL '10 seconds', NOW(), 'interrupted')`,
          { bind: [jobId, workerId] },
        );
      }

      let ranCount = 0;
      let ranDeferred = new Deferred<void>();
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-cap-ignores-interrupted',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        ranDeferred.fulfill();
        return null;
      });
      await runner.start();
      // Same warm-up as the "abandons" test above — wait for LISTEN to
      // be established before NOTIFYing.
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      await Promise.race([
        ranDeferred.promise,
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('handler never ran')), 5000),
        ),
      ]);

      assert.strictEqual(ranCount, 1, 'handler ran despite 3 prior interrupts');

      let job = (await adapter.execute(
        `SELECT status FROM jobs WHERE id = $1`,
        { bind: [jobId] },
      )) as unknown as { status: string }[];
      assert.strictEqual(
        job[0].status,
        'resolved',
        'job resolved cleanly — cap was not burned by the interrupted prior runs',
      );
    });

    test('cap is hit when prior reservations are explicitly completed', async function (assert) {
      // Same shape as the `abandons` test, but with `completion_reason`
      // explicitly set to 'completed'. This pins the new cap query down:
      // 'completed' rows count just like the legacy NULL-reason rows.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      for (let workerId of ['completed-worker-A', 'completed-worker-B']) {
        await adapter.execute(
          `INSERT INTO job_reservations
            (job_id, worker_id, locked_until, completed_at, completion_reason)
           VALUES ($1, $2, NOW() - INTERVAL '10 seconds', NOW(), 'completed')`,
          { bind: [jobId, workerId] },
        );
      }

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-cap-counts-completed',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let abandoned = false;
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as { status: string }[];
        if (rows[0].status === 'rejected') {
          abandoned = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.true(
        abandoned,
        'job abandoned with two prior `completed` reservations',
      );
      assert.strictEqual(ranCount, 0, 'handler never ran');
    });

    test('cap counts reservations whose worker was killed', async function (assert) {
      // A worker SIGKILLed while running a job (the kernel's out-of-memory
      // killer) has its reservation closed as 'killed'. Those count toward
      // the cap, so a job that runs its container out of memory is abandoned
      // instead of being re-queued after every kill.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      for (let workerId of ['oom-killed-worker-A', 'oom-killed-worker-B']) {
        await adapter.execute(
          `INSERT INTO job_reservations (job_id, worker_id, locked_until)
           VALUES ($1, $2, NOW() + INTERVAL '10 seconds')`,
          { bind: [jobId, workerId] },
        );
        // What the worker-manager's exit handler does for a SIGKILLed child.
        await finalizeOrphanedReservations(
          adapter,
          workerId,
          orphanedReservationReason('SIGKILL', false),
        );
      }

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-cap-counts-killed',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let result: { message?: string } | null = null;
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as {
          status: string;
          result: { message?: string } | null;
        }[];
        if (rows[0].status === 'rejected') {
          result = rows[0].result;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(result, 'job abandoned after its worker was killed twice');
      assert.ok(
        result?.message?.includes(
          'abandoned after 2 failed attempts (max=2); the worker running it was killed 2 time(s)',
        ),
        `job.result.message says the worker was killed, got: ${result?.message}`,
      );
      assert.strictEqual(ranCount, 0, 'handler never ran');
    });

    // One attempt of `jobId` under a fresh reservation for `workerId` that
    // stages `urls` (an index pass's pending rows, under the attempt's own
    // staging id) and then runs its child's heap out: what the worker-manager
    // does when a child reports it.
    async function heapOutAttempt(
      jobId: number,
      workerId: string,
      urls: string[],
    ) {
      let [{ id: reservationId }] = (await adapter.execute(
        `INSERT INTO job_reservations (job_id, worker_id, locked_until)
         VALUES ($1, $2, NOW() + INTERVAL '10 seconds') RETURNING id`,
        { bind: [jobId, workerId] },
      )) as unknown as { id: number }[];
      for (let url of urls) {
        await adapter.execute(
          `INSERT INTO boxel_index_pending
             (url, file_alias, type, generation, realm_url, job_id, staging_id)
           VALUES ($1, $1, 'instance', 1, 'http://test-realm/', $2, $3)`,
          {
            bind: [
              `http://test-realm/${url}`,
              jobId,
              `job:${jobId}.${reservationId}`,
            ],
          },
        );
      }
      await finalizeOrphanedReservations(adapter, workerId, 'heap-exhausted');
    }

    async function completionReasons(jobId: number): Promise<string[]> {
      let rows = (await adapter.execute(
        `SELECT completion_reason FROM job_reservations WHERE job_id = $1 ORDER BY id`,
        { bind: [jobId] },
      )) as unknown as { completion_reason: string }[];
      return rows.map((r) => r.completion_reason);
    }

    test('attempts that ran the heap out do not use up the reservation cap', async function (assert) {
      // An index job stages its rows as it goes and a retry resumes from them,
      // so an attempt that ran the child's heap out is progress. Two of them
      // must not abandon the job the way two kills would.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      let staged: string[] = [];
      for (let workerId of ['heap-out-worker-A', 'heap-out-worker-B']) {
        // Each attempt resumes from what the last one staged and visits one
        // more file before its heap runs out.
        staged.push(`${workerId}.json`);
        await heapOutAttempt(jobId, workerId, staged);
      }
      assert.deepEqual(
        await completionReasons(jobId),
        ['heap-exhausted', 'heap-exhausted'],
        'each attempt staged a file the last one had not',
      );

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-heap-out-retried',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let status = 'unfulfilled';
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as { status: string }[];
        status = rows[0].status;
        if (status !== 'unfulfilled') {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.strictEqual(status, 'resolved', 'the third attempt ran the job');
      assert.strictEqual(ranCount, 1, 'handler ran once');
    });

    test('a job that keeps running the heap out is abandoned at its own cap', async function (assert) {
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      let staged: string[] = [];
      for (let workerId of [
        'heap-out-worker-C',
        'heap-out-worker-D',
        'heap-out-worker-E',
      ]) {
        staged.push(`${workerId}.json`);
        await heapOutAttempt(jobId, workerId, staged);
      }

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-heap-out-cap',
        maxTimeoutSec: 2,
        maxHeapExhaustedCount: 3,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let result: { message?: string } | null = null;
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as {
          status: string;
          result: { message?: string } | null;
        }[];
        if (rows[0].status === 'rejected') {
          result = rows[0].result;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(result, 'job abandoned after three attempts ran the heap out');
      assert.ok(
        result?.message?.startsWith(
          "Job abandoned after 3 attempts ran the worker's heap out (max=3)",
        ),
        `job.result.message says the heap ran out, got: ${result?.message}`,
      );
      assert.strictEqual(ranCount, 0, 'handler never ran');
    });

    test('an attempt that ran its heap out without staging anything new counts toward the reservation cap', async function (assert) {
      // A pass that dies in discovery, before its first visit, stages nothing:
      // its retry would resume from the same place and die the same way.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      // The first attempt visits a file; the next only copies it forward; the
      // third stages nothing at all.
      await heapOutAttempt(jobId, 'heap-out-worker-F', ['visited.json']);
      await heapOutAttempt(jobId, 'heap-out-worker-G', ['visited.json']);
      await heapOutAttempt(jobId, 'heap-out-worker-H', []);
      assert.deepEqual(
        await completionReasons(jobId),
        [
          'heap-exhausted',
          'heap-exhausted-without-progress',
          'heap-exhausted-without-progress',
        ],
        'only the attempt that staged a new file made progress',
      );

      let ranCount = 0;
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-heap-out-no-progress',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranCount++;
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      let started = Date.now();
      let result: { message?: string } | null = null;
      while (Date.now() - started < 5000) {
        let rows = (await adapter.execute(`SELECT * FROM jobs WHERE id = $1`, {
          bind: [jobId],
        })) as unknown as {
          status: string;
          result: { message?: string } | null;
        }[];
        if (rows[0].status === 'rejected') {
          result = rows[0].result;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(result, 'job abandoned at the reservation cap');
      assert.strictEqual(
        result?.message,
        "Job abandoned after 2 failed attempts (max=2); 2 attempt(s) ran the worker's heap out before staging anything new",
      );
      assert.strictEqual(ranCount, 0, 'handler never ran');
    });

    test('a kill during the manager shutdown does not count toward the cap', async function (assert) {
      // The shutdown's straggler phase SIGKILLs any child still running its
      // handler; that interruption is the deploy's, not the job's.
      await runner.destroy();

      let [{ id: jobId }] = (await adapter.execute(
        `INSERT INTO jobs (job_type, args, status, timeout)
         VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
      )) as unknown as { id: number }[];

      for (let workerId of [
        'drained-worker-A',
        'drained-worker-B',
        'drained-worker-C',
      ]) {
        await adapter.execute(
          `INSERT INTO job_reservations (job_id, worker_id, locked_until)
           VALUES ($1, $2, NOW() + INTERVAL '10 seconds')`,
          { bind: [jobId, workerId] },
        );
        await finalizeOrphanedReservations(
          adapter,
          workerId,
          orphanedReservationReason('SIGKILL', true),
        );
      }

      let ranDeferred = new Deferred<void>();
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q-cap-ignores-drain-kills',
        maxTimeoutSec: 2,
      });
      runner.register('logJob', async () => {
        ranDeferred.fulfill();
        return null;
      });
      await runner.start();
      await new Promise((r) => setTimeout(r, 250));
      await adapter.execute(`NOTIFY jobs`);

      await Promise.race([
        ranDeferred.promise,
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('handler never ran')), 5000),
        ),
      ]);
      assert.ok(true, 'handler ran despite 3 kills during shutdowns');
    });

    test('successful job marks its own reservation completed', async function (assert) {
      // Pins the pg-queue success path: when a worker finishes a job
      // (resolved or rejected by the handler), the reservation row is
      // closed with completion_reason = 'completed' so it counts toward
      // the cap on the next attempt. Without this stamp the cap-of-2
      // logic would treat the row as ambiguous (NULL, "still open").
      runner.register('logJob', async () => null);

      let job = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'completion-reason-success',
        timeout: 5,
        args: null,
      });
      await job.done;

      let rows = (await adapter.execute(
        `SELECT completion_reason FROM job_reservations WHERE job_id = $1`,
        { bind: [job.id] },
      )) as unknown as { completion_reason: string | null }[];
      assert.strictEqual(rows.length, 1, 'one reservation row was created');
      assert.strictEqual(
        rows[0].completion_reason,
        'completed',
        'successful run records completion_reason = "completed"',
      );
    });

    // Wait for a reservation row to close, then hand it back. Used by the
    // finalize tests below, whose jobs never reach a verdict — so there is no
    // `job.done` to await.
    async function waitForClosedReservation(jobId: number) {
      // Budget has to clear the runner's 10s poll interval: `start()` returns
      // before `LISTEN jobs` is established, so a `NOTIFY` from publish can be
      // lost and the poll is then the only thing that picks the job up.
      let started = Date.now();
      while (Date.now() - started < 20000) {
        let rows = (await adapter.execute(
          `SELECT * FROM job_reservations WHERE job_id = $1 ORDER BY id`,
          { bind: [jobId] },
        )) as unknown as {
          id: number;
          completed_at: Date | null;
          completion_reason: string | null;
        }[];
        if (rows[0]?.completed_at) {
          return rows;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`reservation for job ${jobId} never closed`);
    }

    test('releases its reservation when the job was decided while the handler ran', async function (assert) {
      // The verdict is unavoidably lost here — something else already wrote
      // this job's outcome, and overwriting it would be worse. Leaving the
      // reservation open is what must not happen: its lease outlives the
      // attempt, and the worker-manager watchdog cannot tell an open row
      // whose lease lapsed from a worker wedged inside its handler. It would
      // reject the job a second time and kill this (healthy) worker.
      let jobIdFromHandler: number | undefined;
      runner.register('logJob', async (args: any) => {
        jobIdFromHandler = args.jobInfo.jobId;
        // Stand in for the watchdog deciding the job out from under us.
        await adapter.execute(
          `UPDATE jobs SET status='rejected', finished_at=NOW(),
             result='{"status":500,"message":"watchdog"}'::jsonb
           WHERE id=$1`,
          { bind: [args.jobInfo.jobId] },
        );
        return null;
      });

      let job = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'decided-underneath',
        timeout: 5,
        args: {},
      });
      // The job ends up rejected by the seeded outcome, and nothing awaits it.
      // Without a handler attached, the publisher's poll would surface an
      // unhandled rejection if it drained before teardown.
      job.done.catch(() => {});
      let reservations = await waitForClosedReservation(job.id);

      assert.strictEqual(
        jobIdFromHandler,
        job.id,
        'the handler ran for the published job',
      );
      assert.strictEqual(
        reservations.length,
        1,
        'exactly one reservation was created',
      );
      assert.strictEqual(
        reservations[0].completion_reason,
        'interrupted',
        'the reservation is closed as interrupted, not left open for the watchdog',
      );

      let [jobRow] = (await adapter.execute(
        `SELECT status, result FROM jobs WHERE id = $1`,
        { bind: [job.id] },
      )) as unknown as {
        status: string;
        result: { message?: string } | null;
      }[];
      assert.strictEqual(
        jobRow.status,
        'rejected',
        'the outcome already on the job row is left alone',
      );
      assert.strictEqual(
        jobRow.result?.message,
        'watchdog',
        'the finalize did not overwrite the existing result',
      );
    });

    test('commits a verdict produced past the lease when no live reservation competes', async function (assert) {
      // A retried job always has a sibling reservation row, so treating any
      // sibling as a competitor would discard the verdict of every retry that
      // overran its lease — and an unrecorded verdict is what strands the
      // reservation in the first place. Only a reservation that is still open
      // AND unexpired owns the job.
      runner.register('logJob', async (args: any) => {
        await adapter.execute(
          `UPDATE job_reservations SET locked_until = NOW() - INTERVAL '1 second'
           WHERE id=$1`,
          { bind: [args.jobInfo.reservationId] },
        );
        await adapter.execute(
          `INSERT INTO job_reservations
             (job_id, worker_id, locked_until, completed_at, completion_reason)
           VALUES ($1, 'earlier-attempt', NOW() - INTERVAL '1 minute', NOW(), 'completed')`,
          { bind: [args.jobInfo.jobId] },
        );
        return 42;
      });

      let job = await publisher.publish<number>({
        jobType: 'logJob',
        concurrencyGroup: 'lease-lapsed-uncontested',
        timeout: 5,
        args: {},
      });

      assert.strictEqual(
        await job.done,
        42,
        'the verdict is recorded even though the lease had lapsed',
      );
    });

    test('yields a verdict produced past the lease to the worker now holding the job', async function (assert) {
      runner.register('logJob', async (args: any) => {
        await adapter.execute(
          `UPDATE job_reservations SET locked_until = NOW() - INTERVAL '1 second'
           WHERE id=$1`,
          { bind: [args.jobInfo.reservationId] },
        );
        await adapter.execute(
          `INSERT INTO job_reservations (job_id, worker_id, locked_until)
           VALUES ($1, 'worker-that-reclaimed-it', NOW() + INTERVAL '5 minutes')`,
          { bind: [args.jobInfo.jobId] },
        );
        return null;
      });

      let job = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'lease-lapsed-contested',
        timeout: 5,
        args: {},
      });
      let reservations = await waitForClosedReservation(job.id);

      assert.strictEqual(
        reservations[0].completion_reason,
        'completed',
        'closed rather than left to age out, and counted: the retry would run ' +
          'under the same deadline this attempt just overran, so a job that ' +
          'always overruns must still run out of attempts',
      );
      assert.strictEqual(
        reservations[1].completed_at,
        null,
        "the reclaiming worker's reservation is untouched",
      );

      let [jobRow] = (await adapter.execute(
        `SELECT status FROM jobs WHERE id = $1`,
        { bind: [job.id] },
      )) as unknown as { status: string }[];
      assert.strictEqual(
        jobRow.status,
        'unfulfilled',
        'the job is left for the worker that holds it',
      );
    });

    test('worker stops waiting for a job that outruns its lease', async function (assert) {
      // The abort deadline is the reservation's lease — the job's own timeout
      // clamped by the worker ceiling — so here the job's 1s timeout binds
      // under a 2s ceiling.
      let events: string[] = [];
      let runs = 0;
      let logJob = async () => {
        let me = runs;
        events.push(`job${me} start`);
        if (runs++ === 0) {
          await new Promise((r) => setTimeout(r, 3000));
        }
        events.push(`job${me} finish`);
        return me;
      };

      runner.register('logJob', logJob);

      let job = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'log-group',
        timeout: 1,
        args: null,
      });

      try {
        await job.done;
        throw new Error(`expected timeout to be thrown`);
      } catch (error: any) {
        // The elapsed figure is real wall clock, so match the shape rather
        // than pinning a number that can drift by a tick.
        assert.true(
          new RegExp(
            `^Timed-out after 1s without progress from job ${job.id} \\(ran \\d+s\\)$`,
          ).test(error.message),
          `the timeout names the silence window and the elapsed time (got: ${error.message})`,
        );
      }
    });

    // Concurrency control using different queues is only supported in pg-queue,
    // so these are not tests that are shared with the browser queue implementation.
    module('multiple queue clients', function (nestedHooks) {
      let runner2: QueueRunner;
      let adapter2: PgAdapter;
      nestedHooks.beforeEach(async function () {
        adapter2 = new PgAdapter();
        runner2 = new PgQueueRunner({ adapter: adapter2, workerId: 'q2' });
        await runner2.start();

        // Because we need tight timing control for this test, ensure both
        // adapters have active DB connections before measuring behavior.
        await adapter.execute('select 1');
        await adapter2.execute('select 1');
      });

      nestedHooks.afterEach(async function () {
        await runner2.destroy();
        await adapter2.close();
      });

      test('jobs in different concurrency groups can run in parallel', async function (assert) {
        let events: string[] = [];

        let logJob = async (jobNum: number) => {
          events.push(`job${jobNum} start`);
          await new Promise((r) => setTimeout(r, 500));
          events.push(`job${jobNum} finish`);
        };

        runner.register('logJob', logJob);
        runner2.register('logJob', logJob);

        // Await job1's publish so it is durably enqueued (and picked up by a
        // worker during the sleep below) before job2 is published — the
        // assertion below depends on job1 starting first.
        let job1 = await publisher.publish({
          jobType: 'logJob',
          concurrencyGroup: 'log-group',
          timeout: 5000,
          args: 1,
        });
        // start the 2nd job before the first job finishes
        await new Promise((r) => setTimeout(r, 100));
        let job2 = await publisher.publish({
          jobType: 'logJob',
          concurrencyGroup: 'other-group',
          timeout: 5000,
          args: 2,
        });

        await Promise.all([job1.done, job2.done]);
        assert.deepEqual(
          events,
          ['job1 start', 'job2 start', 'job1 finish', 'job2 finish'],
          `different-group jobs overlap; job1=${job1.id} job2=${job2.id}; ` +
            `events=${JSON.stringify(events)}`,
        );
      });

      test('jobs are processed serially within a particular queue across different queue clients', async function (assert) {
        let events: string[] = [];

        let logJob = async (jobNum: number) => {
          events.push(`job${jobNum} start`);
          await new Promise((r) => setTimeout(r, 500));
          events.push(`job${jobNum} finish`);
        };

        runner.register('logJob', logJob);
        runner2.register('logJob', logJob);

        // Await each publish so job1 is durably enqueued (its created_at
        // fixed) before job2 is published. Workers dequeue by (created_at,
        // id); leaving the publishes unawaited let job1's INSERT race job2's
        // under load, so the two could share a created_at and run out of
        // enqueue order.
        let job1 = await publisher.publish({
          jobType: 'logJob',
          concurrencyGroup: 'log-group',
          timeout: 5000,
          args: 1,
        });
        // start the 2nd job before the first job finishes
        await new Promise((r) => setTimeout(r, 100));
        let job2 = await publisher.publish({
          jobType: 'logJob',
          concurrencyGroup: 'log-group',
          timeout: 5000,
          args: 2,
        });

        await Promise.all([job1.done, job2.done]);
        let enqueueOrder = await adapter.execute(
          `SELECT id, args, created_at FROM jobs WHERE id IN ($1, $2) ORDER BY created_at, id`,
          { bind: [job1.id, job2.id] },
        );
        assert.deepEqual(
          events,
          ['job1 start', 'job1 finish', 'job2 start', 'job2 finish'],
          `same-group jobs run in enqueue order; job1=${job1.id} job2=${job2.id}; ` +
            `persisted order=${JSON.stringify(enqueueOrder)}; events=${JSON.stringify(
              events,
            )}`,
        );
      });

      test('a job that outruns its lease is failed rather than handed to a peer mid-flight', async function (assert) {
        // A handler that kept running past its lease would leave the job
        // claimable while still working on it, so a peer would run the same job
        // concurrently — two workers writing the same rows. Aborting at the
        // lease instead costs the peer retry: a job that cannot finish inside
        // its own timeout fails, and that failure is attributable to the
        // attempt that actually ran.
        let events: string[] = [];
        let runs = 0;
        let logJob = async () => {
          let me = runs;
          events.push(`job${me} start`);
          if (runs++ === 0) {
            await new Promise((r) => setTimeout(r, 2000));
          }
          events.push(`job${me} finish`);
          return me;
        };

        runner.register('logJob', logJob);
        runner2.register('logJob', logJob);

        let job = await publisher.publish({
          jobType: 'logJob',
          concurrencyGroup: 'log-group',
          timeout: 1,
          args: null,
        });

        // Well past the 1s lease, then kick the queue so a peer would claim
        // the job if it were still claimable.
        await new Promise((r) => setTimeout(r, 1500));
        await adapter.execute('NOTIFY jobs');

        try {
          await job.done;
          throw new Error('expected the timed-out job to be rejected');
        } catch (error: any) {
          assert.true(
            new RegExp(
              `^Timed-out after 1s without progress from job ${job.id} \\(ran \\d+s\\)$`,
            ).test(error.message),
            `the attempt that ran owns the failure (got: ${error.message})`,
          );
        }

        // Give a peer a chance to pick it up, so the assertion below means
        // "nobody claimed it" rather than "nobody has got round to it yet".
        await new Promise((r) => setTimeout(r, 300));
        assert.false(
          events.includes('job1 start'),
          `no peer re-ran the job; events=${JSON.stringify(events)}`,
        );
      });
    });
  });

  module('queue - high priority worker', function (hooks) {
    let publisher: QueuePublisher;
    let runner: QueueRunner;
    let adapter: PgAdapter;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      publisher = new PgQueuePublisher(adapter);
      runner = new PgQueueRunner({
        adapter,
        workerId: 'q1',
        maxTimeoutSec: 1,
        priority: 10,
      });
      await runner.start();
    });

    hooks.afterEach(async function () {
      await runner.destroy();
      await publisher.destroy();
      await closeTestPgAdapter(adapter);
    });

    test('worker can be set to only process jobs greater or equal to a particular priority', async function (assert) {
      let events: string[] = [];
      let logJob = async ({ name }: { name: string }) => {
        events.push(name);
      };
      runner.register('logJob', logJob);

      let lowPriorityJob = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: null,
        timeout: 1,
        args: { name: 'low priority' },
        priority: 0,
      });
      let highPriorityJob1 = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'logGroup',
        timeout: 1,
        args: { name: 'high priority 1' },
        priority: 10,
      });
      let highPriorityJob2 = await publisher.publish({
        jobType: 'logJob',
        concurrencyGroup: 'logGroup',
        timeout: 1,
        args: { name: 'high priority 2' },
        priority: 11,
      });

      await highPriorityJob1.done;
      await highPriorityJob2.done;
      await Promise.race([
        lowPriorityJob.done,
        // the low priority job will never get picked up, so we race it against a timeout
        new Promise((r) => setTimeout(r, 2)),
      ]);

      assert.deepEqual(
        events.sort(),
        ['high priority 1', 'high priority 2'],
        'only the high priority jobs were processed',
      );
    });
  });

  // A lane family groups lanes: its exclusive work runs in a group named for
  // the family and runs alone, and its writer lanes are groups of their own
  // that run side by side. Each test gates its jobs, so a job starts when the
  // queue lets it and finishes only when the test says.
  //
  // "Did not start" is only evidence once something shows a runner looked. So
  // each such assertion publishes a control job after the one being held back,
  // in an unrelated lane, and waits for the control to start: runners claim
  // the oldest job they are allowed to, so a free runner that took the control
  // passed over the held job because the queue would not let it start. Where
  // runners claim at different priority floors, the control is published at
  // the held job's priority, so the runner that takes it is one that could
  // have taken the held job.
  //
  // A module gets one runner per entry of `runnerFloors`, each claiming at
  // that priority floor.
  function setupLaneFamilies(hooks: NestedHooks, runnerFloors: number[]) {
    const family = 'indexing:http://test-realm/lanes/';
    const lane = (writer: string) => `${family}#user:${writer}`;

    let publisher: QueuePublisher;
    let runners: PgQueueRunner[];
    // Refilled in place for each test, so a module can destructure them once.
    let adapters: PgAdapter[] = [];
    let events: string[] = [];
    // The floor of the runner that started each job.
    let startedAtFloor = new Map<string, number>();
    let gates: Map<string, Deferred<void>>;
    let starts: Map<string, Deferred<void>>;
    let published: Promise<unknown>[];
    let dones: Map<string, Promise<unknown>>;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapters.splice(
        0,
        adapters.length,
        await createTestPgAdapter(),
        ...runnerFloors.slice(1).map(() => new PgAdapter()),
      );
      publisher = new PgQueuePublisher(adapters[0]);
      runners = adapters.map(
        (adapter, i) =>
          new PgQueueRunner({
            adapter,
            workerId: `lanes-${i}`,
            priority: runnerFloors[i],
          }),
      );
      events.length = 0;
      startedAtFloor.clear();
      gates = new Map();
      starts = new Map();
      published = [];
      dones = new Map();
      for (let [i, runner] of runners.entries()) {
        runner.register('laneJob', async ({ name }: { name: string }) => {
          events.push(`${name} start`);
          startedAtFloor.set(name, runnerFloors[i]);
          starts.get(name)?.fulfill();
          await gates.get(name)?.promise;
          events.push(`${name} finish`);
          return { name };
        });
        await runner.start();
      }
      for (let adapter of adapters) {
        await adapter.execute('select 1');
      }
    });

    hooks.afterEach(async function () {
      for (let gate of gates.values()) {
        gate.fulfill();
      }
      await kick();
      await Promise.allSettled(published);
      for (let runner of runners) {
        await runner.destroy();
      }
      await publisher.destroy();
      for (let adapter of adapters) {
        await adapter.close();
      }
      await closeTestPgAdapter(adapters[0]);
    });

    // Enqueues a gated job, and resolves once the publish has committed.
    async function publishLaneJob(
      name: string,
      opts: {
        concurrencyGroup: string | null;
        laneFamily?: string | null;
        priority?: number;
      },
    ) {
      gates.set(name, new Deferred());
      starts.set(name, new Deferred());
      let job = await publisher.publish({
        jobType: 'laneJob',
        concurrencyGroup: opts.concurrencyGroup,
        ...(opts.laneFamily !== undefined
          ? { laneFamily: opts.laneFamily }
          : {}),
        timeout: 60,
        priority: opts.priority ?? 0,
        args: { name },
      });
      published.push(job.done);
      dones.set(name, job.done);
      return job;
    }

    // Wakes every runner, so a job the queue has just let start does not wait
    // out a runner's poll interval.
    async function kick() {
      await adapters[0].execute('NOTIFY jobs');
    }

    async function started(name: string, timeoutMs = 15_000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          starts.get(name)!.promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `${name} did not start within ${timeoutMs}ms; events=${JSON.stringify(events)}`,
                  ),
                ),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    function hasStarted(name: string) {
      return events.includes(`${name} start`);
    }

    // Lets a job finish, and waits for its completion to commit. It sends no
    // wake of its own, so whatever starts next is claimed on the queue's own
    // wakes, as in production: the runner that ran the job claiming again, a
    // publish, or a completion that leaves an exclusive job pending.
    async function finish(name: string) {
      gates.get(name)!.fulfill();
      await dones.get(name);
    }

    // Publishes a control job in a lane nothing else uses and waits for it to
    // start. See the comment above.
    async function afterAControlStarts(
      name: string,
      { priority }: { priority?: number } = {},
    ) {
      await publishLaneJob(name, {
        concurrencyGroup: `control:${name}`,
        priority,
      });
      await started(name);
    }

    function floorOf(name: string) {
      return startedAtFloor.get(name);
    }

    // Publishes through the current test's publisher.
    function publishJob(args: QueuePublishArgs<PgPrimitive>) {
      return publisher.publish(args);
    }

    return {
      family,
      lane,
      adapters,
      events,
      publishJob,
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
      floorOf,
    };
  }

  module('queue - lane families', function (hooks) {
    // Three all-priority runners.
    let {
      family,
      lane,
      adapters,
      events,
      publishJob,
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
    } = setupLaneFamilies(hooks, [0, 0, 0]);

    test('two writer lanes of one family run side by side', async function (assert) {
      await publishLaneJob('a', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await started('a');
      await publishLaneJob('b', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
      });
      await started('b');
      assert.deepEqual(
        events,
        ['a start', 'b start'],
        "b's lane started while a's was still running",
      );
    });

    test("a family's exclusive work waits for its running writer lanes", async function (assert) {
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await started('writer');
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
      });
      await afterAControlStarts('control');
      assert.false(
        hasStarted('exclusive'),
        'the exclusive job waits while a writer lane runs',
      );

      await finish('writer');
      await started('exclusive');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        ['writer start', 'writer finish', 'exclusive start'],
        'it starts once the writer lane is done',
      );
    });

    test("writer lanes wait for their family's running exclusive work", async function (assert) {
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
      });
      await started('exclusive');
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await afterAControlStarts('control');
      assert.false(
        hasStarted('writer'),
        'the writer lane waits while the exclusive job runs',
      );

      await finish('exclusive');
      await started('writer');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        ['exclusive start', 'exclusive finish', 'writer start'],
        'it starts once the exclusive job is done',
      );
    });

    // Every job published before families existed, and every job type that
    // never runs in a writer lane, records no family. Such a job in the
    // family's group has to exclude the family's writer lanes both ways, or
    // switching lanes on would let them run beside it.
    test('a job published without a family is its family’s exclusive work', async function (assert) {
      await publishLaneJob('writer-1', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await started('writer-1');
      await publishLaneJob('legacy', { concurrencyGroup: family });
      await afterAControlStarts('control-1');
      assert.false(
        hasStarted('legacy'),
        'a family-less job in the family group waits for a running writer lane',
      );

      await finish('writer-1');
      await started('legacy');
      await publishLaneJob('writer-2', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
      });
      await afterAControlStarts('control-2');
      assert.false(
        hasStarted('writer-2'),
        'and a writer lane waits for a running family-less job',
      );

      await finish('legacy');
      await started('writer-2');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        [
          'writer-1 start',
          'writer-1 finish',
          'legacy start',
          'legacy finish',
          'writer-2 start',
        ],
        'the lanes took turns',
      );
    });

    // Writes arriving faster than they finish must not keep the family
    // occupied, or the exclusive job would never find it empty.
    test('a writer job does not start ahead of an older pending exclusive job', async function (assert) {
      await publishLaneJob('writer-a', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await started('writer-a');
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
      });
      await publishLaneJob('writer-b', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
      });
      await afterAControlStarts('control');
      assert.false(
        hasStarted('writer-b'),
        "b's lane could run beside a's, but not ahead of the exclusive job queued before it",
      );

      await finish('writer-a');
      await started('exclusive');
      await afterAControlStarts('control-2');
      assert.false(hasStarted('writer-b'), 'nor beside it');

      await finish('exclusive');
      await started('writer-b');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        [
          'writer-a start',
          'writer-a finish',
          'exclusive start',
          'exclusive finish',
          'writer-b start',
        ],
        'the exclusive job ran in its turn',
      );
    });

    // Writers run at the user-initiated tier and a from-scratch pass at the
    // system tier, so the pending exclusive job neither holds a later writer
    // job back nor costs the family a lane: both writers run at once. It takes
    // its turn once the family is idle.
    test('an older lower-tier exclusive job costs its family neither a turn nor a lane', async function (assert) {
      await publishLaneJob('writer-a', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer-a');
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPriority,
      });
      await publishLaneJob('writer-b', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer-b');
      assert.false(
        hasStarted('exclusive'),
        "b's lane outranks the exclusive job and runs beside a's, while the exclusive job waits for the family to empty",
      );

      await finish('writer-a');
      await finish('writer-b');
      await started('exclusive');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        [
          'writer-a start',
          'writer-b start',
          'writer-a finish',
          'writer-b finish',
          'exclusive start',
        ],
        'the exclusive job took its turn once both lanes were done',
      );
    });

    test('a family runs at most two writer lanes at once', async function (assert) {
      for (let writer of ['a', 'b']) {
        await publishLaneJob(writer, {
          concurrencyGroup: lane(writer),
          laneFamily: family,
        });
        await started(writer);
      }
      await publishLaneJob('c', {
        concurrencyGroup: lane('c'),
        laneFamily: family,
      });
      await afterAControlStarts('control');
      assert.false(
        hasStarted('c'),
        'a third writer lane waits while two run: the runner that took the later control passed it over',
      );

      await finish('a');
      await started('c');
      assert.deepEqual(
        events.filter((event) => !event.startsWith('control')),
        ['a start', 'b start', 'a finish', 'c start'],
        'it starts when one of the two finishes, beside the other',
      );
    });

    test('a hold on a family holds every lane in it, and a hold on a lane holds that lane', async function (assert) {
      let familyHold = await JobClaimHold.acquire(adapters[0], family, 60_000);
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
      });
      await afterAControlStarts('control-1');
      assert.false(
        hasStarted('writer'),
        'a hold on the family holds a writer lane',
      );
      await familyHold.release();
      await started('writer');

      let laneHold = await JobClaimHold.acquire(adapters[0], lane('b'), 60_000);
      await publishLaneJob('held', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
      });
      await publishLaneJob('free', {
        concurrencyGroup: lane('c'),
        laneFamily: family,
      });
      await started('free');
      assert.false(
        hasStarted('held'),
        "a hold on one writer lane holds that lane and not the family's others",
      );
      await laneHold.release();
      await finish('writer');
      await started('held');
      assert.true(
        hasStarted('held'),
        'the lane runs once its hold is released',
      );
    });

    test('a running job with no concurrency group holds no other lane', async function (assert) {
      await publishLaneJob('ungrouped', { concurrencyGroup: null });
      await started('ungrouped');
      await publishLaneJob('grouped', { concurrencyGroup: 'some-group' });
      await started('grouped');
      await publishLaneJob('ungrouped-2', { concurrencyGroup: null });
      await afterAControlStarts('control');
      assert.deepEqual(
        {
          grouped: hasStarted('grouped'),
          secondUngrouped: hasStarted('ungrouped-2'),
        },
        { grouped: true, secondUngrouped: false },
        'a lane with a group starts beside it, and jobs with no group take turns among themselves',
      );
    });

    // Coalescing is per lane. A publish never merges into another writer's
    // lane, pending or in flight, and a job published without a family merges
    // with one that names its own group as the family: both are the family's
    // exclusive work.
    test('publishes coalesce within a lane and never across lanes', async function (assert) {
      registerQueueJobDefinition({
        jobType: 'laneCoalesceJob',
        coalesce: ({ incoming, candidates }: QueueCoalesceContext) =>
          candidates[0]
            ? { type: 'join', jobId: candidates[0].id }
            : { type: 'insert', job: incoming },
      });
      // Published before any runner can run the type, so every job is still
      // pending when the next publish looks for one to join.
      let publish = async (
        concurrencyGroup: string,
        laneFamily?: string | null,
      ) =>
        await publishJob({
          jobType: 'laneCoalesceJob',
          concurrencyGroup,
          ...(laneFamily !== undefined ? { laneFamily } : {}),
          timeout: 60,
          args: null,
        });
      let a1 = await publish(lane('a'), family);
      let b1 = await publish(lane('b'), family);
      let a2 = await publish(lane('a'), family);
      let exclusive = await publish(family, family);
      let legacy = await publish(family);
      assert.deepEqual(
        {
          secondInA: a2.id === a1.id,
          bOwnJob: b1.id !== a1.id,
          exclusiveOwnJob: exclusive.id !== a1.id && exclusive.id !== b1.id,
          legacyJoinsExclusive: legacy.id === exclusive.id,
        },
        {
          secondInA: true,
          bOwnJob: true,
          exclusiveOwnJob: true,
          legacyJoinsExclusive: true,
        },
        'each lane coalesces its own publishes only',
      );
      let rows = (await adapters[0].execute(
        `SELECT concurrency_group, lane_family FROM jobs
          WHERE job_type = 'laneCoalesceJob' ORDER BY id`,
      )) as { concurrency_group: string; lane_family: string | null }[];
      assert.deepEqual(
        rows,
        [
          { concurrency_group: lane('a'), lane_family: family },
          { concurrency_group: lane('b'), lane_family: family },
          { concurrency_group: family, lane_family: family },
        ],
        'the rows record the lane and family each was published with',
      );
    });
  });

  // A high-priority runner floors at the bottom of the user-initiated tier and
  // never claims system-tier work; an all-priority runner claims everything. A
  // deploy that reindexes every realm keeps the all-priority pool busy with
  // system work for hours, so a realm's system-tier exclusive job, such as a
  // from-scratch pass, can stay pending all that time while the realm's users
  // keep saving.
  module('queue - lane families across worker tiers', function (hooks) {
    const highPriority = userInitiatedPrerenderHtmlPriority;
    const allPriority = systemInitiatedPrerenderHtmlPriority;

    let {
      family,
      lane,
      events,
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
      floorOf,
    } = setupLaneFamilies(hooks, [highPriority, highPriority, allPriority]);

    // Occupies the all-priority runner with another realm's system work, as a
    // deploy's reindex of every realm occupies the all-priority pool.
    async function occupyTheAllPriorityRunner() {
      await publishLaneJob('other realm', {
        concurrencyGroup: 'indexing:http://test-realm/other/',
        priority: systemInitiatedPriority,
      });
      await started('other realm');
    }

    function familyEvents() {
      return events.filter(
        (event) =>
          !event.startsWith('control') && !event.startsWith('other realm'),
      );
    }

    test('a user-initiated writer job starts past an older pending system-tier exclusive job', async function (assert) {
      await occupyTheAllPriorityRunner();
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPriority,
      });
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer');
      assert.deepEqual(
        {
          writerRanOn: floorOf('writer'),
          exclusiveStarted: hasStarted('exclusive'),
        },
        { writerRanOn: highPriority, exclusiveStarted: false },
        'a high-priority runner took the save while the exclusive job waits for the all-priority runner',
      );
    });

    test('a pending lower-tier exclusive job does not cost its family a writer lane', async function (assert) {
      await occupyTheAllPriorityRunner();
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPriority,
      });
      await publishLaneJob('writer-a', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer-a');
      await publishLaneJob('writer-b', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer-b');
      assert.deepEqual(
        familyEvents(),
        ['writer-a start', 'writer-b start'],
        "b's lane runs beside a's: the pass it outranks takes nothing from the family while it waits",
      );
    });

    // The running case of the same rule, and the one a deploy's reindex hits:
    // the pass is not merely queued but holding the family, and a save must
    // still go through. Indexing tolerates the overlap — see the lane rules in
    // the claim query.
    test('a user-initiated writer job starts while a system-tier exclusive job of its family is running', async function (assert) {
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPriority,
      });
      await started('exclusive');
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer');
      assert.deepEqual(
        { writerRanOn: floorOf('writer'), events: familyEvents() },
        {
          writerRanOn: highPriority,
          events: ['exclusive start', 'writer start'],
        },
        'a high-priority runner took the save while the pass was still running',
      );
    });

    // An exclusive job at the writer's own tier, such as an operator's reindex
    // of the realm, is work the user is waiting on rather than background work,
    // so it keeps the family to itself.
    test('a writer job waits for a running exclusive job at its own tier', async function (assert) {
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('exclusive');
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await afterAControlStarts('control', { priority: userInitiatedPriority });
      assert.false(
        hasStarted('writer'),
        'the runner that took the later control passed the writer job over',
      );

      await finish('exclusive');
      await started('writer');
      assert.deepEqual(
        familyEvents(),
        ['exclusive start', 'exclusive finish', 'writer start'],
        'it started once the exclusive job was done',
      );
    });

    // The tier line is priority, not job type or family, so the render family's
    // own pair of priorities splits across it exactly as the index family's
    // does.
    test('the same holds at the render tiers, where a running system render does not hold a user render back', async function (assert) {
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPrerenderHtmlPriority,
      });
      await started('exclusive');
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPrerenderHtmlPriority,
      });
      await started('writer');
      assert.deepEqual(
        { writerRanOn: floorOf('writer'), events: familyEvents() },
        {
          writerRanOn: highPriority,
          events: ['exclusive start', 'writer start'],
        },
        'the user-tier render ran while the system-tier one held the family',
      );
    });

    // The high-priority runner that ran the writer can't claim the exclusive
    // job, and the all-priority runner has already found nothing to do and
    // gone back to sleep. So only a wake from the writer's completion can
    // start the exclusive job before the all-priority runner's next poll,
    // which is 10 s away.
    test('an older lower-tier exclusive job starts once its family is idle with no writer job pending', async function (assert) {
      await occupyTheAllPriorityRunner();
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: systemInitiatedPriority,
      });
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer');
      await finish('other realm');
      // Gives the all-priority runner time to scan, find the exclusive job's
      // family busy, and sleep.
      await new Promise((r) => setTimeout(r, 500));
      await finish('writer');
      await started('exclusive', 5_000);
      assert.deepEqual(
        {
          events: familyEvents(),
          exclusiveRanOn: floorOf('exclusive'),
        },
        {
          events: ['writer start', 'writer finish', 'exclusive start'],
          exclusiveRanOn: allPriority,
        },
        'the all-priority runner took the exclusive job once the family was idle',
      );
    });

    // An exclusive job at the user-initiated tier, such as a from-scratch pass
    // of the base realm, is one the high-priority runners claim too, so it
    // keeps its turn ahead of the writer jobs queued after it.
    test("an older pending exclusive job at the writer's own tier still holds the writer back", async function (assert) {
      await publishLaneJob('writer-a', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await started('writer-a');
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await publishLaneJob('writer-b', {
        concurrencyGroup: lane('b'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await afterAControlStarts('control', { priority: userInitiatedPriority });
      assert.false(
        hasStarted('writer-b'),
        "b's lane does not start ahead of the exclusive job queued before it",
      );

      await finish('writer-a');
      await started('exclusive');
      await afterAControlStarts('control-2', {
        priority: userInitiatedPriority,
      });
      assert.false(hasStarted('writer-b'), 'nor beside it');

      await finish('exclusive');
      await started('writer-b');
      assert.deepEqual(
        familyEvents(),
        [
          'writer-a start',
          'writer-a finish',
          'exclusive start',
          'exclusive finish',
          'writer-b start',
        ],
        'the exclusive job ran in its turn',
      );
    });
  });

  // The other lane-family modules put every runner's floor at the bottom of a
  // tier, where a runner that can claim a writer job can also claim an
  // exclusive job at the writer's tier. A runner floored inside the tier, like
  // the index-only pool the worker manager can start at the user indexing
  // priority, can claim the writer job and not the exclusive one.
  module('queue - lane families within a tier', function (hooks) {
    const allPriority = systemInitiatedPrerenderHtmlPriority;

    let {
      family,
      lane,
      events,
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
      floorOf,
    } = setupLaneFamilies(hooks, [userInitiatedPriority, allPriority]);

    test('a writer job does not start ahead of an older same-tier exclusive job its free runner cannot claim', async function (assert) {
      // Keeps the all-priority runner busy, so the exclusive job stays pending.
      await publishLaneJob('other realm', {
        concurrencyGroup: 'indexing:http://test-realm/other/',
        priority: systemInitiatedPriority,
      });
      await started('other realm');
      await publishLaneJob('exclusive', {
        concurrencyGroup: family,
        laneFamily: family,
        priority: userInitiatedPrerenderHtmlPriority,
      });
      await publishLaneJob('writer', {
        concurrencyGroup: lane('a'),
        laneFamily: family,
        priority: userInitiatedPriority,
      });
      await afterAControlStarts('control', { priority: userInitiatedPriority });
      assert.false(
        hasStarted('writer'),
        'the runner floored at the writer job passed it over, since the exclusive job queued first is in its tier',
      );

      await finish('other realm');
      await started('exclusive');
      await finish('exclusive');
      await started('writer');
      assert.deepEqual(
        {
          events: events.filter(
            (event) =>
              !event.startsWith('control') && !event.startsWith('other realm'),
          ),
          writerRanOn: floorOf('writer'),
        },
        {
          events: ['exclusive start', 'exclusive finish', 'writer start'],
          writerRanOn: allPriority,
        },
        'the all-priority runner took the exclusive job first and the writer job after it',
      );
    });
  });

  // The automation tier against each lane that could claim it. Each module
  // pairs two runners, and each test first holds one of them with a job only
  // it can claim, so which runner takes the next job is decided by the floors
  // rather than by which runner wakes first.
  module('queue - automation lane', function (hooks) {
    const automation = automationInitiatedPriority;
    const highPriority = userInitiatedPrerenderHtmlPriority;

    let {
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
      floorOf,
    } = setupLaneFamilies(hooks, [highPriority, automation]);

    test('an automation run is claimed by the automation lane and never by a high-priority worker', async function (assert) {
      await publishLaneJob('earlier run', {
        concurrencyGroup: 'automation:earlier',
        priority: automationInitiatedPriority,
      });
      await started('earlier run');
      await publishLaneJob('run', {
        concurrencyGroup: 'automation:run',
        priority: automationInitiatedPriority,
      });
      await afterAControlStarts('control', {
        priority: userInitiatedPrerenderHtmlPriority,
      });
      assert.false(
        hasStarted('run'),
        'the free high-priority worker passed over the older automation run',
      );

      await finish('earlier run');
      await started('run');
      assert.deepEqual(
        { earlier: floorOf('earlier run'), run: floorOf('run') },
        { earlier: automation, run: automation },
        'both runs went to the automation lane',
      );
    });

    test('an automation worker claims user-initiated jobs when no automation run is due', async function (assert) {
      await publishLaneJob('run', {
        concurrencyGroup: 'automation:run',
        priority: automationInitiatedPriority,
      });
      await started('run');
      await publishLaneJob('user render', {
        concurrencyGroup: 'prerender-html:user',
        priority: userInitiatedPrerenderHtmlPriority,
      });
      await started('user render');
      await finish('run');

      await publishLaneJob('user index', {
        concurrencyGroup: 'indexing:http://test-realm/user/',
        priority: userInitiatedPriority,
      });
      await started('user index');
      assert.deepEqual(
        {
          userRender: floorOf('user render'),
          userIndex: floorOf('user index'),
        },
        { userRender: highPriority, userIndex: automation },
        'with the high-priority worker busy, the automation worker took the user index job',
      );
    });
  });

  module(
    'queue - automation runs without an automation lane',
    function (hooks) {
      const allPriority = systemInitiatedPrerenderHtmlPriority;

      let {
        publishLaneJob,
        started,
        hasStarted,
        finish,
        afterAControlStarts,
        floorOf,
      } = setupLaneFamilies(hooks, [
        userInitiatedPrerenderHtmlPriority,
        allPriority,
      ]);

      test('an all-priority worker claims an automation run that a high-priority worker passes over', async function (assert) {
        await publishLaneJob('system work', {
          concurrencyGroup: 'indexing:http://test-realm/system/',
          priority: systemInitiatedPriority,
        });
        await started('system work');
        await publishLaneJob('run', {
          concurrencyGroup: 'automation:run',
          priority: automationInitiatedPriority,
        });
        await afterAControlStarts('control', {
          priority: userInitiatedPrerenderHtmlPriority,
        });
        assert.false(
          hasStarted('run'),
          'the free high-priority worker passed over the automation run',
        );

        await finish('system work');
        await started('run');
        assert.strictEqual(
          floorOf('run'),
          allPriority,
          'the all-priority worker ran it',
        );
      });
    },
  );

  // A system-index worker floors at the system indexing tier and registers
  // only the indexing job types (the worker-manager's `--systemIndexCount`
  // lane). The all-priority worker beside it registers everything. A stand-in
  // job type plays the realm's HTML pass, so the test exercises the claim
  // query's floor and job-type filter without the prerender-html coalescer.
  module('queue - system-index lane', function (hooks) {
    const realmURL = 'http://test-realm/system-index/';
    const renderJobType = 'stand-in-prerender-html';

    let publisher: QueuePublisher;
    let adapters: PgAdapter[];
    let systemIndexRunner: PgQueueRunner;
    let allPriorityRunner: PgQueueRunner;
    let startedBy: Map<string, string>;
    let starts: Map<string, Deferred<void>>;
    let gates: Map<string, Deferred<void>>;
    let published: Promise<unknown>[];

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapters = [await createTestPgAdapter(), new PgAdapter()];
      publisher = new PgQueuePublisher(adapters[0]);
      startedBy = new Map();
      starts = new Map();
      gates = new Map();
      published = [];
      let handler =
        (worker: string) =>
        async ({ name }: { name: string }) => {
          startedBy.set(name, worker);
          starts.get(name)?.fulfill();
          await gates.get(name)?.promise;
          return { name };
        };
      systemIndexRunner = new PgQueueRunner({
        adapter: adapters[0],
        workerId: 'system-index',
        priority: systemInitiatedPriority,
      });
      for (let jobType of INDEX_JOB_TYPES) {
        systemIndexRunner.register(jobType, handler('system-index'));
      }
      allPriorityRunner = new PgQueueRunner({
        adapter: adapters[1],
        workerId: 'all-priority',
        priority: systemInitiatedPrerenderHtmlPriority,
      });
      for (let jobType of [...INDEX_JOB_TYPES, renderJobType]) {
        allPriorityRunner.register(jobType, handler('all-priority'));
      }
      await systemIndexRunner.start();
      await allPriorityRunner.start();
    });

    hooks.afterEach(async function () {
      for (let gate of gates.values()) {
        gate.fulfill();
      }
      await adapters[0].execute('NOTIFY jobs');
      await Promise.allSettled(published);
      await systemIndexRunner.destroy();
      await allPriorityRunner.destroy();
      await publisher.destroy();
      await adapters[1].close();
      await closeTestPgAdapter(adapters[0]);
    });

    function track(name: string) {
      starts.set(name, new Deferred());
      gates.set(name, new Deferred());
    }

    async function publishRender(name: string, priority: number) {
      track(name);
      let job = await publisher.publish({
        jobType: renderJobType,
        concurrencyGroup: `prerender-html:${realmURL}${name}/`,
        timeout: 60,
        priority,
        args: { name },
      });
      published.push(job.done);
    }

    // Published the way the reconcile sweep publishes a transient-render
    // index retry: system tier, on the realm's own indexing lane.
    async function publishIndexRetry(name: string, url: string) {
      track(name);
      let job = await publisher.publish({
        jobType: 'incremental-index',
        concurrencyGroup: `indexing:${realmURL}`,
        timeout: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
        priority: systemInitiatedPriority,
        args: {
          ...makeIncrementalArgsWithCallerMetadata(
            {
              realmURL,
              realmUsername: 'owner',
              changes: [{ url, operation: 'update' }],
              ignoreData: {},
            },
            null,
          ),
          name,
        },
      });
      published.push(job.done);
    }

    async function started(name: string, timeoutMs = 15_000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          starts.get(name)!.promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `${name} did not start within ${timeoutMs}ms; started=${JSON.stringify([...startedBy])}`,
                  ),
                ),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    test('an index job queued behind a running HTML pass is claimed by the system-index worker', async function (assert) {
      await publishRender('html pass', systemInitiatedPrerenderHtmlPriority);
      await started('html pass');
      assert.strictEqual(
        startedBy.get('html pass'),
        'all-priority',
        'the all-priority worker runs the HTML pass',
      );

      await publishIndexRetry('index retry', `${realmURL}card.json`);
      await started('index retry');
      assert.strictEqual(
        startedBy.get('index retry'),
        'system-index',
        'the system-index worker runs the index job while the HTML pass is still running',
      );
    });

    test('a free system-index worker passes over HTML work at every tier', async function (assert) {
      // Only the all-priority worker registers the HTML job type, so this
      // holds it.
      await publishRender('held', systemInitiatedPrerenderHtmlPriority);
      await started('held');
      await publishRender('system html', systemInitiatedPrerenderHtmlPriority);
      await publishRender('user html', userInitiatedPrerenderHtmlPriority);

      // An index job published after both HTML jobs: the system-index worker
      // claims oldest-first among what it may run, so its start proves it
      // passed over the older HTML jobs rather than not having looked yet.
      await publishIndexRetry('control', `${realmURL}control.json`);
      await started('control');
      assert.strictEqual(startedBy.get('control'), 'system-index');
      assert.false(
        startedBy.has('system html'),
        'the free system-index worker left the system-tier HTML job pending',
      );
      assert.false(
        startedBy.has('user html'),
        'the free system-index worker left the user-tier HTML job pending',
      );

      for (let name of ['held', 'system html', 'user html']) {
        gates.get(name)!.fulfill();
      }
      await started('system html');
      await started('user html');
      assert.strictEqual(startedBy.get('user html'), 'all-priority');
      assert.strictEqual(startedBy.get('system html'), 'all-priority');
    });
  });

  module('queue - automation lane and system-tier work', function (hooks) {
    const allPriority = systemInitiatedPrerenderHtmlPriority;

    let {
      publishLaneJob,
      started,
      hasStarted,
      finish,
      afterAControlStarts,
      floorOf,
    } = setupLaneFamilies(hooks, [automationInitiatedPriority, allPriority]);

    test('an automation worker never claims system-tier work', async function (assert) {
      await publishLaneJob('system work', {
        concurrencyGroup: 'indexing:http://test-realm/system/',
        priority: systemInitiatedPriority,
      });
      await started('system work');
      await publishLaneJob('more system work', {
        concurrencyGroup: 'indexing:http://test-realm/other-system/',
        priority: systemInitiatedPriority,
      });
      await afterAControlStarts('control', {
        priority: automationInitiatedPriority,
      });
      assert.false(
        hasStarted('more system work'),
        'the free automation worker passed over the system-tier job',
      );

      await finish('system work');
      await started('more system work');
      assert.strictEqual(
        floorOf('more system work'),
        allPriority,
        'the all-priority worker ran it',
      );
    });
  });

  module(
    'queue - high priority worker and all priority worker',
    function (hooks) {
      let publisher: QueuePublisher;
      let allPriorityRunner: QueueRunner;
      let highPriorityRunner: QueueRunner;
      let adapter: PgAdapter;
      let adapter2: PgAdapter;

      hooks.beforeEach(async function () {
        prepareTestDB();
        adapter = await createTestPgAdapter();
        adapter2 = new PgAdapter();
        publisher = new PgQueuePublisher(adapter);
        allPriorityRunner = new PgQueueRunner({
          adapter,
          workerId: 'q1',
          maxTimeoutSec: 1,
          priority: 0,
        });
        highPriorityRunner = new PgQueueRunner({
          adapter: adapter2,
          workerId: 'hp1',
          priority: 100,
        });
        await allPriorityRunner.start();
        await highPriorityRunner.start();

        // Because we need tight timing control for this test, ensure both
        // adapters have active DB connections before measuring behavior.
        await adapter.execute('select 1');
        await adapter2.execute('select 1');
      });

      hooks.afterEach(async function () {
        await allPriorityRunner.destroy();
        await highPriorityRunner.destroy();
        await publisher.destroy();
        await adapter2.close();
        await closeTestPgAdapter(adapter);
      });

      test('concurrency group enforces concurrency against running jobs', async function (assert) {
        // Emulate realm server start up with full indexing competing with
        // incremental indexing. make slow jobs with low priority so the
        // concurrency group we are testing is waiting on a low priority worker.
        // make another job with high priority worker that runs while the low
        // priority job with same concurrency group is still waiting.

        let events: string[] = [];

        let slowLogJob = async (jobNum: number) => {
          events.push(`job${jobNum} start`);
          await new Promise((r) => setTimeout(r, 500));
          events.push(`job${jobNum} finish`);
        };
        let fastLogJob = async (jobNum: number) => {
          events.push(`job${jobNum} start`);
          await new Promise((r) => setTimeout(r, 10));
          events.push(`job${jobNum} finish`);
        };

        allPriorityRunner.register('slowLogJob', slowLogJob);
        allPriorityRunner.register('fastLogJob', fastLogJob);
        highPriorityRunner.register('fastLogJob', fastLogJob);

        let promiseForSlowJob1 = publisher.publish({
          jobType: 'slowLogJob',
          concurrencyGroup: 'other-group',
          timeout: 5000,
          priority: 0,
          args: 1,
        });
        // start the 2nd slow job before the first job finishes
        await new Promise((r) => setTimeout(r, 100));
        let promiseForSlowJob2 = publisher.publish({
          jobType: 'slowLogJob',
          concurrencyGroup: 'log-group', // same concurrency group as the fast job
          timeout: 5000,
          priority: 0,
          args: 2,
        });
        // start the fast job after the 2nd slow job is published but before the
        // first job finishes
        await new Promise((r) => setTimeout(r, 100));
        let promiseForFastJob3 = publisher.publish({
          jobType: 'fastLogJob',
          concurrencyGroup: 'log-group', // same concurrency group as the waiting slow job
          timeout: 5000,
          priority: 100, // this is a high priority job so it should be picked up by the idle high priority runner immediately
          args: 3,
        });

        let [slowJob1, slowJob2, fastJob3] = await Promise.all([
          promiseForSlowJob1,
          promiseForSlowJob2,
          promiseForFastJob3,
        ]);
        await Promise.all([slowJob1.done, slowJob2.done, fastJob3.done]);

        assert.deepEqual(events, [
          'job1 start',
          // job 3 is a high priority job and it should not be blocked because
          // job 2 is waiting--concurrency group is based on running jobs not
          // waiting jobs
          'job3 start',
          'job3 finish',
          'job1 finish',
          'job2 start',
          'job2 finish',
        ]);
      });
    },
  );
});
