import './instrument.ts';
import {
  type QueuePublisher,
  type QueueRunner,
  type QueuePublishArgs,
  type QueuePublishRequest,
  type QueueCoalesceJoinUpdate,
  type QueueResultMapper,
  type QueueWaiter,
  type QueueJobSpec,
  type QueueCoalesceCandidate,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
  type PgPrimitive,
  type Expression,
  type JobInfo,
  getQueueJobCoalesceHandler,
  handedOffTo,
  normalizeQueueJobSpec,
  identityResultMapper,
  makeQueueWaiter,
  param,
  separatedByCommas,
  addExplicitParens,
  any,
  query,
  logger,
  asExpressions,
  Deferred,
  Job,
  registerJobHeartbeat,
  unregisterJobHeartbeat,
  releaseJob,
  forgetReleasedJob,
  userInitiatedPriority,
  userInitiatedPrerenderHtmlPriority,
} from '@cardstack/runtime-common';
import { FROM_SCRATCH_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/indexer';
// Side-effect imports: these modules call registerQueueJobDefinition() at
// load time, so any process that constructs a PgQueuePublisher gets the
// coalesce handlers registered before publish() is called.
import '@cardstack/runtime-common/jobs/capture';
import '@cardstack/runtime-common/jobs/codemod-batch';
import '@cardstack/runtime-common/jobs/codemod-dry-run';
import '@cardstack/runtime-common/jobs/full-reindex-advance';
import '@cardstack/runtime-common/tasks/full-reindex';
import '@cardstack/runtime-common/tasks/media-cache-gc';
import '@cardstack/runtime-common/tasks/prerender-html';
import '@cardstack/runtime-common/tasks/prerender-html-reconcile';
import '@cardstack/runtime-common/tasks/scoped-css-gc';
import '@cardstack/runtime-common/tasks/shadow-index';
import type { PgAdapter } from './pg-adapter.ts';
import type { JobReservationsTable, JobsTable } from './job-tables.ts';
import {
  acquireLaneLocks,
  NO_CONCURRENCY_GROUP_KEY,
} from './job-concurrency-lock.ts';
import {
  isExclusiveLane,
  laneFamilyOf,
  type JobsAlias,
} from '@cardstack/runtime-common/jobs/lane-family';
import { flattenErrorForJsonb } from './flatten-error-for-jsonb.ts';
import { WorkLoop } from './work-loop.ts';
import { finalizeJobVerdict, releaseJobReservation } from './job-finalize.ts';
import * as Sentry from '@sentry/node';

const log = logger('queue');

// Ceiling on how long any single job may occupy a worker, whatever timeout it
// declares. It clamps the reservation's lease — and with it the handler's abort
// deadline, which is the same value — so it is the backstop behind every job
// type's own budget rather than a deadline competing with it.
//
// Set to the largest timeout any job type declares, so in a deployed worker it
// never binds: `Math.min` always picks the job's own, shorter budget. What it
// bounds is a caller declaring something absurd, and it is how a test runner
// keeps aborts short without restating a smaller timeout at every publish site.
const MAX_JOB_TIMEOUT_SEC = FROM_SCRATCH_JOB_TIMEOUT_SEC;

// How long a lease outlives the handler deadline it protects.
//
// The invariant: a lease is how long a worker owns a job; the deadline is how
// long its handler may run. The lease has to outlast the deadline, or a
// handler has no uncontested moment in which to record what it did.
//
// Sharing one instant denies it that moment. The deadline fires, the handler
// throws, and by the time it reaches `finalizeJobVerdict` the job is already
// claimable: a peer that gets there first makes the verdict `superseded`, so
// it is discarded and the job runs again — repeatedly, because every attempt
// loses the same race. The cost lands twice, in duplicated work and in a job
// whose recorded state never catches up with what actually happened.
//
// `findStuckReservations` already defends the same boundary from the other
// side, with the same 30 seconds and for the same stated reason — "the lease
// boundary is not synchronized with the finalize transaction". This is that
// protection applied to the claim path, which had none: the instant
// `locked_until` passed, a peer could take the job.
//
// The window only has to cover a `finalizeJobVerdict` transaction against a
// database that answered the rest of the pass in milliseconds, so 30s is
// generous. Its price is how long a genuinely dead worker delays a retry —
// and because a progressing job extends its lease, that delay is measured
// from the job's last heartbeat rather than from its claim: a worker lost
// mid-pass holds its job for one deadline plus this window, however long the
// pass had already been running.
const LEASE_GRACE_SEC = 30;

// How often a worker checks that the job it is running is still unfulfilled.
// Something other than the worker can finish a running job — deleting a realm
// cancels its running index and prerender jobs, and a user can cancel a
// realm's indexing — and the handler is never told. The worker stops waiting
// for that handler at the next check rather than at its deadline, which a
// handler that keeps heartbeating may never reach, so the jobs queued behind
// it don't wait on work nobody will keep.
const RUNNING_JOB_STATUS_CHECK_MS = 2000;

// The race outcome for a job something else finished while its handler ran.
class JobFinishedElsewhere extends Error {
  name = 'JobFinishedElsewhere';
}

interface CoalesceCandidateRow extends Pick<
  JobsTable,
  | 'id'
  | 'job_type'
  | 'concurrency_group'
  | 'lane_family'
  | 'timeout'
  | 'priority'
  | 'args'
  | 'initiated_by'
> {}

export class PgQueuePublisher implements QueuePublisher {
  #isDestroyed = false;
  #pgClient: PgAdapter;
  #pollInterval = 10000;
  #notifiers: Map<number, Set<QueueWaiter>> = new Map();
  #notificationRunner: WorkLoop | undefined;

  constructor(pgClient: PgAdapter) {
    this.#pgClient = pgClient;
  }

  async #query(expression: Expression) {
    return await query(this.#pgClient, expression);
  }

  private addWaiter(id: number, waiter: QueueWaiter) {
    if (!this.#notificationRunner && !this.#isDestroyed) {
      this.#notificationRunner = new WorkLoop(
        'notificationRunner',
        this.#pollInterval,
      );
      this.#notificationRunner.run(async (loop) => {
        await this.#pgClient.listen(
          'jobs_finished',
          loop.wake.bind(loop),
          async () => {
            while (!loop.shuttingDown) {
              await this.drainNotifications(loop);
              await loop.sleep();
            }
          },
          // A job that finished while the connection was down sent its
          // notification to no one: look for finished jobs now rather than at
          // the next poll.
          { onReconnect: loop.wake.bind(loop) },
        );
      });
    }
    let waiters = this.#notifiers.get(id);
    if (!waiters) {
      waiters = new Set();
      this.#notifiers.set(id, waiters);
    }
    waiters.add(waiter);
  }

  private async drainNotifications(loop: WorkLoop) {
    while (!loop.shuttingDown) {
      let waitingIds = [...this.#notifiers.keys()];
      if (waitingIds.length === 0) {
        return;
      }
      log.debug('jobs waiting for notification: %s', waitingIds);
      let result = (await this.#query([
        `SELECT id, status, result FROM jobs WHERE status != 'unfulfilled' AND (`,
        ...any(waitingIds.map((id) => [`id=`, param(id)])),
        `)`,
      ] as Expression)) as Pick<JobsTable, 'id' | 'status' | 'result'>[];
      if (result.length === 0) {
        log.debug(`no jobs to notify`);
        return;
      }
      for (let row of result) {
        let waiters = this.#notifiers.get(row.id) ?? new Set();
        this.#notifiers.delete(row.id);
        let successor =
          row.status === 'resolved' ? handedOffTo(row.result) : undefined;
        if (successor !== undefined) {
          // The job handed its work to another one, so its waiters wait on
          // that job instead and settle with its result. The loop reads the
          // successor's row on its next round, so one that has already
          // finished settles them at once.
          log.debug(
            `job %s handed its work to job %s; moving its waiters`,
            row.id,
            successor,
          );
          for (let waiter of waiters) {
            this.addWaiter(successor, waiter);
          }
          continue;
        }
        log.debug(
          `notifying caller that job %s finished with %s`,
          row.id,
          row.status,
        );
        for (let waiter of waiters) {
          if (row.status === 'resolved') {
            waiter.fulfillFromResult(row.result);
          } else {
            waiter.rejectFromResult(row.result);
          }
        }
      }
    }
  }

  // Coalescing is per lane: a candidate shares the incoming job's group and
  // its family. Different writer lanes of one family are never merged, pending
  // or in flight. A job published without a family matches one that names its
  // own group as the family, since both are that family's exclusive work.
  private async findCoalesceCandidates(
    queryFn: (expression: Expression) => Promise<unknown>,
    lane: Pick<QueueJobSpec, 'concurrencyGroup' | 'laneFamily'>,
  ): Promise<{
    pending: QueueCoalesceCandidate[];
    inFlight: QueueCoalesceCandidate[];
  }> {
    // Pending candidates are locked FOR UPDATE so a concurrent publisher
    // can't merge into the same row. In-flight rows are read in the same
    // snapshot but not locked: the worker is the only writer that should
    // commit a status change on them, and our advisory locks prevent
    // another publisher from racing us on this lane.
    let rows = (await queryFn([
      `SELECT j.id, j.job_type, j.concurrency_group, j.lane_family, j.timeout,
              j.priority, j.args, j.initiated_by,
              EXISTS (
                SELECT 1 FROM job_reservations r
                WHERE r.job_id = j.id
                  AND r.locked_until > NOW()
                  AND r.completed_at IS NULL
              ) as in_flight
       FROM jobs j
       WHERE j.status='unfulfilled'
         AND j.concurrency_group IS NOT DISTINCT FROM`,
      param(lane.concurrencyGroup),
      `AND ${laneFamilyOf('j')} IS NOT DISTINCT FROM`,
      param(lane.laneFamily ?? lane.concurrencyGroup),
      `ORDER BY j.created_at, j.id`,
    ])) as (CoalesceCandidateRow & { in_flight: boolean })[];

    let pendingIds: number[] = [];
    let pending: QueueCoalesceCandidate[] = [];
    let inFlight: QueueCoalesceCandidate[] = [];
    for (let row of rows) {
      let candidate: QueueCoalesceCandidate = {
        id: row.id,
        jobType: row.job_type,
        concurrencyGroup: row.concurrency_group,
        laneFamily: row.lane_family,
        timeout: row.timeout,
        priority: row.priority,
        args: row.args,
        ...(Array.isArray(row.initiated_by)
          ? { initiatedBy: row.initiated_by as string[] }
          : {}),
      };
      if (row.in_flight) {
        inFlight.push(candidate);
      } else {
        pending.push(candidate);
        pendingIds.push(row.id);
      }
    }

    if (pendingIds.length > 0) {
      await queryFn([
        `SELECT id FROM jobs WHERE`,
        ...any(pendingIds.map((id) => [`id=`, param(id)])),
        `FOR UPDATE`,
      ] as Expression);
    }

    return { pending, inFlight };
  }

  private async insertJob(
    queryFn: (expression: Expression) => Promise<unknown>,
    job: QueueJobSpec,
  ) {
    let { nameExpressions, valueExpressions } = asExpressions({
      args: job.args,
      job_type: job.jobType,
      concurrency_group: job.concurrencyGroup,
      lane_family: job.laneFamily ?? null,
      priority: job.priority,
      timeout: job.timeout,
      // Left null when the publish named nobody, which is a different answer
      // from an empty set: a row recording no user reads as the realm owner,
      // while one recording an empty set would gate nobody at all.
      initiated_by: job.initiatedBy?.length ? job.initiatedBy : null,
    } as Pick<
      JobsTable,
      | 'args'
      | 'job_type'
      | 'concurrency_group'
      | 'lane_family'
      | 'timeout'
      | 'priority'
      | 'initiated_by'
    >);
    let [{ id: jobId }] = (await queryFn([
      'INSERT INTO JOBS',
      ...addExplicitParens(separatedByCommas(nameExpressions)),
      'VALUES',
      ...addExplicitParens(separatedByCommas(valueExpressions)),
      'RETURNING id',
    ] as Expression)) as Pick<JobsTable, 'id'>[];
    return jobId;
  }

  private async jobIsPendingAndUnreserved(
    queryFn: (expression: Expression) => Promise<unknown>,
    jobId: number,
  ): Promise<boolean> {
    let rows = (await queryFn([
      `SELECT j.id
       FROM jobs j
       WHERE j.id =`,
      param(jobId),
      `AND j.status='unfulfilled'
       AND NOT EXISTS (
         SELECT 1 FROM job_reservations r
         WHERE r.job_id = j.id
           AND r.locked_until > NOW()
           AND r.completed_at IS NULL
       )
       FOR UPDATE`,
    ])) as { id: number }[];
    return rows.length > 0;
  }

  private async updateJobForCoalesce(
    queryFn: (expression: Expression) => Promise<unknown>,
    jobId: number,
    update: QueueCoalesceJoinUpdate,
  ): Promise<boolean> {
    let setClauses: Expression[] = [];
    if (update.jobType !== undefined) {
      setClauses.push(['job_type=', param(update.jobType)]);
    }
    if (update.args !== undefined) {
      setClauses.push(['args=', param(update.args)]);
    }
    if (update.priority !== undefined) {
      setClauses.push(['priority=', param(update.priority)]);
      // Stamped only when the join raises the priority. The right-hand side
      // of every SET clause reads the row as it was before the UPDATE, so
      // `priority` here is the old value.
      setClauses.push([
        'priority_raised_at = CASE WHEN',
        param(update.priority),
        '> priority THEN NOW() ELSE priority_raised_at END',
      ]);
    }
    if (update.timeout !== undefined) {
      setClauses.push(['timeout=', param(update.timeout)]);
    }
    if (update.initiatedBy !== undefined) {
      setClauses.push([
        'initiated_by=',
        param(update.initiatedBy.length ? update.initiatedBy : null),
      ]);
    }
    if (setClauses.length === 0) {
      return true;
    }

    let setExpression: Expression = [];
    for (let clause of setClauses) {
      if (setExpression.length > 0) {
        setExpression.push(',');
      }
      setExpression.push(...clause);
    }

    let updatedRows = (await queryFn([
      'UPDATE jobs SET ',
      ...setExpression,
      ' WHERE id=',
      param(jobId),
      `AND status='unfulfilled'
       AND NOT EXISTS (
         SELECT 1 FROM job_reservations r
         WHERE r.job_id = jobs.id
           AND r.locked_until > NOW()
           AND r.completed_at IS NULL
       )
       RETURNING id`,
    ])) as { id: number }[];
    return updatedRows.length > 0;
  }

  private async coalesceAndGetCanonicalJobId(
    incoming: QueueJobSpec,
    coalesce: (context: QueueCoalesceContext) => QueueCoalesceDecision,
  ): Promise<number> {
    return await this.#pgClient.withConnection(async (queryFn) => {
      let shouldRetry = true;
      while (shouldRetry) {
        try {
          await queryFn(['BEGIN']);
          await queryFn(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE']);
          await acquireLaneLocks(queryFn, {
            concurrencyGroup: incoming.concurrencyGroup,
            laneFamily: incoming.laneFamily ?? null,
          });

          let { pending, inFlight } = await this.findCoalesceCandidates(
            queryFn,
            incoming,
          );
          let decision = coalesce({
            incoming,
            candidates: pending,
            inFlightCandidates: inFlight,
          });
          let jobId: number;

          if (decision.type === 'insert') {
            let insertJob = decision.job ?? incoming;
            jobId = await this.insertJob(queryFn, insertJob);
          } else {
            jobId = decision.jobId;
            let isInFlightTarget = inFlight.some((c) => c.id === jobId);
            if (isInFlightTarget) {
              // Attaching as a late waiter on an already-claimed job. The
              // worker holds the args in memory and won't see DB writes,
              // so the join must not request an `update`. The waiter is
              // wired up in `publish()` via `addWaiter(jobId, ...)`.
              if (decision.update !== undefined) {
                throw new Error(
                  `coalesce returned a join with update for in-flight job ${jobId}; updates cannot reach a running worker`,
                );
              }
              log.debug(
                `attaching late waiter to in-flight job %s (concurrency group %s)`,
                jobId,
                incoming.concurrencyGroup,
              );
            } else {
              let isStillPending = await this.jobIsPendingAndUnreserved(
                queryFn,
                jobId,
              );
              if (!isStillPending) {
                await queryFn(['ROLLBACK']);
                continue;
              }

              if (decision.update) {
                let wasUpdated = await this.updateJobForCoalesce(
                  queryFn,
                  jobId,
                  decision.update,
                );
                if (!wasUpdated) {
                  await queryFn(['ROLLBACK']);
                  continue;
                }
              }
            }
          }

          await queryFn([`NOTIFY jobs`]);
          await queryFn(['COMMIT']);
          return jobId;
        } catch (e: any) {
          if (e.code === '40001') {
            await queryFn(['ROLLBACK']);
            continue;
          }
          throw e;
        }
      }
      throw new Error('unreachable: coalesce retry loop exited');
    });
  }

  // See `QueuePublisher.handOff`. Runs the coalesce rule of the running job's
  // type with the running job as the incoming publish and the lane's pending
  // jobs as candidates, under the same lane locks and isolation a publish
  // takes, so it serializes with every publish into the lane. The merge is
  // taken only when the rule picks `toJobId`, the job the caller judged would
  // redo the running job's work. The running job holds its lane until it
  // finishes, so no worker can claim the merged job before then.
  async handOff({
    fromJobId,
    toJobId,
  }: {
    fromJobId: number;
    toJobId: number;
  }): Promise<boolean> {
    return await this.#pgClient.withConnection(async (queryFn) => {
      for (;;) {
        try {
          await queryFn(['BEGIN']);
          await queryFn(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE']);
          let [from] = (await queryFn([
            `SELECT j.job_type, j.concurrency_group, j.lane_family, j.timeout,
                    j.priority, j.args, j.initiated_by
             FROM jobs j
             WHERE j.id =`,
            param(fromJobId),
            `AND j.status = 'unfulfilled'
             AND EXISTS (
               SELECT 1 FROM job_reservations r
               WHERE r.job_id = j.id
                 AND r.locked_until > NOW()
                 AND r.completed_at IS NULL
             )`,
          ])) as Omit<CoalesceCandidateRow, 'id'>[];
          let coalesce = from
            ? getQueueJobCoalesceHandler(from.job_type)
            : undefined;
          if (!from || !coalesce) {
            await queryFn(['ROLLBACK']);
            return false;
          }
          let incoming: QueueJobSpec = {
            jobType: from.job_type,
            concurrencyGroup: from.concurrency_group,
            laneFamily: from.lane_family,
            timeout: from.timeout,
            priority: from.priority,
            args: from.args,
            ...(Array.isArray(from.initiated_by)
              ? { initiatedBy: from.initiated_by as string[] }
              : {}),
          };
          await acquireLaneLocks(queryFn, {
            concurrencyGroup: incoming.concurrencyGroup,
            laneFamily: incoming.laneFamily ?? null,
          });
          let { pending } = await this.findCoalesceCandidates(
            queryFn,
            incoming,
          );
          let decision = coalesce({
            incoming,
            candidates: pending,
            inFlightCandidates: [],
            handOff: true,
          });
          if (
            decision.type !== 'join' ||
            decision.jobId !== toJobId ||
            !(await this.jobIsPendingAndUnreserved(queryFn, toJobId)) ||
            (decision.update &&
              !(await this.updateJobForCoalesce(
                queryFn,
                toJobId,
                decision.update,
              )))
          ) {
            await queryFn(['ROLLBACK']);
            return false;
          }
          await queryFn(['COMMIT']);
          log.debug(`job %s handed its work to job %s`, fromJobId, toJobId);
          return true;
        } catch (e: any) {
          await queryFn(['ROLLBACK']);
          if (e.code === '40001') {
            continue;
          }
          throw e;
        }
      }
    });
  }

  async publish<TResult = PgPrimitive>({
    mapResult,
    ...request
  }: QueuePublishArgs<TResult>): Promise<Job<TResult>> {
    let spec = normalizeQueueJobSpec(request as QueuePublishRequest);
    let coalesce = getQueueJobCoalesceHandler(spec.jobType);
    let jobId = coalesce
      ? await this.coalesceAndGetCanonicalJobId(spec, coalesce)
      : await this.insertJob(this.#query.bind(this), spec);
    if (!coalesce) {
      log.debug(`%s created, notify jobs`, jobId);
      await this.#query([`NOTIFY jobs`]);
    }
    let deferred = new Deferred<TResult>();
    let job = new Job(jobId, deferred);
    let mapper =
      mapResult == null
        ? (identityResultMapper as QueueResultMapper<TResult>)
        : mapResult;
    this.addWaiter(jobId, makeQueueWaiter(deferred, mapper));
    return job;
  }

  async destroy() {
    this.#isDestroyed = true;
    if (this.#notificationRunner) {
      await this.#notificationRunner.shutDown();
    }
  }
}

// Cap on how many times a job can be reserved before we abandon it. Once a
// job has had this many reservation rows, the next claim attempt marks the
// job rejected instead of starting a new attempt. Two attempts means the
// job got an initial run and one full retry; if both reservations end with
// the job still 'unfulfilled', the symptom is almost always a deterministic
// crash in the worker — looping forever just burns wall-clock waiting on
// 7200s leases.
const MAX_RESERVATION_COUNT_PER_JOB = 2;

// Cap on attempts that ran the child's V8 heap out after staging rows no
// earlier attempt had. Counted apart from the cap above: an index job stages
// its rows as it goes and a retry of the same job resumes from them, skipping
// every file an earlier attempt finished, so such an attempt is progress, not
// a repeat. An attempt that ran its heap out without staging anything new
// (`'heap-exhausted-without-progress'`) counts toward the cap above instead,
// since its retry would resume from the same place. This cap stops a job
// whose attempts each get a little further but never finish.
const MAX_HEAP_EXHAUSTED_COUNT_PER_JOB = 8;

// How many of one family's writer lanes may hold a worker at once. Writer lanes
// exist so one person's cheap save is not queued behind another person's long
// pass, and two lanes are the fewest that give that: the long pass keeps one
// worker and the save gets a second. Each lane past that takes another worker
// out of a pool every realm shares, which a realm with many writers would do to
// every other realm's user-initiated work. So a writer job whose family is at
// the cap waits, as it would have waited behind the family's exclusive lane.
//
// The cap does not move for a lower-tier exclusive job of the family, pending or
// running. Halving a family's writer concurrency to hand a lower-tier job a turn
// is the same tier inversion the barrier and the running-exclusive rule refuse.
//
// It does cost that job its one reliable chance to start, and the replacement is
// an operator's reindex rather than anything the queue arranges. A lower-tier
// exclusive job needs the family *simultaneously* idle, and a single writer lane
// manufactured that: the lane drained, the family was briefly empty, and the
// oldest pending row in it — the exclusive job — was there to be claimed. Two
// lanes make a coincident gap rarer, and on a realm that keeps saving there may
// be none at all. So a system-tier pass is not guaranteed to run; it waits for
// the realm to go quiet. To run one on demand, publish it at the user tier,
// where the barrier below holds the writers off and the family drains for it.
const MAX_CONCURRENT_WRITER_LANES_PER_FAMILY = 2;

// A row's lane and family as non-null keys for the claim query. See the
// comment on that query for why it compares keys.
function laneKey(alias: 'j'): string {
  return `COALESCE(${alias}.concurrency_group, '${NO_CONCURRENCY_GROUP_KEY}')`;
}

function familyKey(alias: 'j'): string {
  return `COALESCE(${laneFamilyOf(alias)}, '${NO_CONCURRENCY_GROUP_KEY}')`;
}

// Whether a row's priority is in the user-initiated tier rather than the
// system tier (see the tier table in runtime-common's queue.ts). The
// high-priority worker pool floors at the bottom of the user-initiated tier, so
// a system-tier job is claimed only by the all-priority pool or, for an index
// job, by a system-index worker where one runs.
function isUserInitiatedTier(alias: JobsAlias): string {
  return `(${alias}.priority >= ${userInitiatedPrerenderHtmlPriority})`;
}

// Wakes every runner when a writer job's completion leaves a pending exclusive
// job in its family. A completion notifies only `jobs_finished`, which runners
// don't listen on, and the worker that ran the writer job goes straight back
// to claiming, which it may do without being able to claim the exclusive job
// (see the lane rules in the claim query). Without this, an idle worker that
// could claim the exclusive job would not scan until its next poll, by which
// time the family is usually busy again. Best-effort: a missed wake only
// leaves the job to that poll.
async function wakeRunnersForPendingExclusive(
  queryFn: (expression: Expression) => Promise<unknown>,
  workerId: string,
  job: JobsTable,
) {
  let family = job.lane_family;
  if (!family || family === job.concurrency_group) {
    return;
  }
  try {
    await queryFn([
      `SELECT pg_notify('jobs', '') WHERE EXISTS (
         SELECT 1 FROM jobs p
          WHERE p.status = 'unfulfilled'
            AND p.concurrency_group =`,
      param(family),
      `AND ${isExclusiveLane('p')}
       )`,
    ]);
  } catch (e: any) {
    log.error(
      `%s: could not wake runners for family %s after job %s: %s`,
      workerId,
      family,
      job.id,
      e?.message ?? e,
    );
  }
}

// The claim query's search for a pending exclusive job `p` of writer job `j`'s
// family that was queued before `j`, for the body of an EXISTS.
function olderPendingExclusive(): string {
  return `SELECT 1 FROM jobs p
           WHERE p.status = 'unfulfilled'
             AND p.concurrency_group = j.lane_family
             AND ${isExclusiveLane('p')}
             AND (p.created_at, p.id) < (j.created_at, j.id)`;
}

// How long a job waited before a worker claimed it, for the claim's log line:
// its wait since it was created and, when a coalesce join raised its priority,
// its wait since then. Postgres returns the bigint waits as strings on some
// adapters, and `waitAtPriorityMs` is null for a job never raised, which logs
// exactly as it did before the raise time was recorded.
export function describeQueueWait(
  queueWaitMs: number | string | null,
  waitAtPriorityMs: number | string | null,
  priority: number,
): string {
  let wait = queueWaitMs == null ? NaN : Number(queueWaitMs);
  let atPriority = waitAtPriorityMs == null ? NaN : Number(waitAtPriorityMs);
  return `${Number.isFinite(wait) ? `${wait}ms` : 'an unknown wait'} in queue${
    Number.isFinite(atPriority)
      ? ` (${atPriority}ms since its priority was raised to ${priority})`
      : ''
  }`;
}

// Called as a worker starts running a job; the function it returns is called
// once the job settles or is abandoned at its deadline. Lets the process that
// hosts the runner record what a job costs it (memory, for one) without the
// queue knowing what is measured.
export type JobObserver = (job: {
  jobId: number;
  jobType: string;
}) => (() => void) | undefined;

export class PgQueueRunner implements QueueRunner {
  #isDestroyed = false;
  #pgClient: PgAdapter;
  #workerId: string;
  #maxTimeoutSec: number;
  #maxReservationCount: number;
  #maxHeapExhaustedCount: number;
  #maxWriterLanesPerFamily: number;
  #pollInterval = 10000;
  #handlers: Map<string, Function> = new Map();
  #jobRunner: WorkLoop | undefined;
  #priority: number;
  #observeJob: JobObserver | undefined;

  constructor({
    adapter,
    workerId,
    maxTimeoutSec = MAX_JOB_TIMEOUT_SEC,
    maxReservationCount = MAX_RESERVATION_COUNT_PER_JOB,
    maxHeapExhaustedCount = MAX_HEAP_EXHAUSTED_COUNT_PER_JOB,
    maxWriterLanesPerFamily = MAX_CONCURRENT_WRITER_LANES_PER_FAMILY,
    priority = 0,
    observeJob,
  }: {
    adapter: PgAdapter;
    workerId: string;
    priority?: number;
    maxTimeoutSec?: number;
    maxReservationCount?: number;
    maxHeapExhaustedCount?: number;
    maxWriterLanesPerFamily?: number;
    observeJob?: JobObserver;
  }) {
    this.#pgClient = adapter;
    this.#workerId = workerId;
    this.#maxTimeoutSec = maxTimeoutSec;
    this.#maxReservationCount = maxReservationCount;
    this.#maxHeapExhaustedCount = maxHeapExhaustedCount;
    this.#maxWriterLanesPerFamily = maxWriterLanesPerFamily;
    this.#priority = priority;
    this.#observeJob = observeJob;
  }

  get priority() {
    return this.#priority;
  }

  register<A, T>(jobType: string, handler: (arg: A) => Promise<T>) {
    log.info(
      `registering job handler for %s, workerId: %s`,
      jobType,
      this.#workerId,
    );
    this.#handlers.set(jobType, handler);
  }

  async start() {
    if (!this.#jobRunner && !this.#isDestroyed) {
      this.#jobRunner = new WorkLoop('jobRunner', this.#pollInterval);
      this.#jobRunner.run(async (loop) => {
        await this.#pgClient.listen(
          'jobs',
          loop.wake.bind(loop),
          async () => {
            while (!loop.shuttingDown) {
              await this.processJobs(loop);
              await loop.sleep();
            }
          },
          // A job published while the connection was down woke no one: look
          // for work now rather than at the next poll.
          { onReconnect: loop.wake.bind(loop) },
        );
      });
    }
  }

  private async runJob(jobType: string, args: PgPrimitive, jobInfo: JobInfo) {
    let handler = this.#handlers.get(jobType);
    if (!handler) {
      throw new Error(`unknown job handler ${jobType}`);
    }

    if (
      args &&
      typeof args === 'object' &&
      !Array.isArray(args) &&
      !('jobInfo' in args)
    ) {
      args.jobInfo = jobInfo;
    }
    return await handler(args);
  }

  private async processJobs(workLoop: WorkLoop) {
    if (this.#handlers.size === 0) {
      // nothing this runner could execute — and the claim query's
      // job-type filter would be malformed with an empty IN list
      return;
    }
    await this.#pgClient.withConnection(async (query) => {
      try {
        while (!workLoop.shuttingDown) {
          log.debug(`%s: processing jobs`, this.#workerId);

          await query(['BEGIN']);
          await query(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE']);

          let jobs = (await query([
            // Find the oldest job that isn't running and that its lane and lane
            // family let start now, and lock it. Break created_at ties on the
            // monotonic id so the job enqueued first always wins — two jobs in
            // the same concurrency group can share a created_at
            // (current_timestamp is the transaction start time), and without
            // the tiebreaker the worker could claim them out of enqueue order.
            //
            // The lane rules, where a job's lane is its concurrency group and
            // its family is `lane_family`, or its group when it names none
            // (see `QueuePublishRequest.laneFamily`):
            //
            // One line runs through all of them: a job at a higher priority
            // tier is never held back by one at a lower tier (the tiers are
            // user-initiated and system; see `isUserInitiatedTier`). A save is
            // on someone's critical path and a background pass is not, so the
            // pass yields, whether it is pending or already running.
            //
            // - One job at a time per lane.
            // - An exclusive job of a family waits for the family to empty, and
            //   every member of the family waits for a running exclusive job of
            //   its own tier or above.
            // - A running exclusive job below a writer lane's tier does not hold
            //   it back. This is what keeps a deploy's system-tier from-scratch
            //   pass from stalling every save in its realm for as long as the
            //   pass runs, which is minutes even when the pass is healthy.
            //   Indexing tolerates the overlap: a pass re-derives its rows from
            //   bytes already on disk and its production rows stay live until
            //   its swap, and a commit that a peer's commit left stale is
            //   re-visited at validation (see `Batch.#findPeerConflicts`), or
            //   re-indexed by a follow-up job when the rounds run out.
            // - Writer lanes of one family run alongside each other, up to
            //   `#maxWriterLanesPerFamily` at once, whatever lower-tier
            //   exclusive work of the family is pending or running.
            // - A writer job does not start ahead of an older pending exclusive
            //   job of its family at the writer's tier or above. With the pools
            //   the worker manager starts, a worker that can claim a writer job
            //   can also claim any exclusive job of its family at the writer's
            //   tier. This barrier is what lets such a job reach an empty
            //   family at all: without it a realm that keeps saving would never
            //   leave a gap, so an operator's own reindex, published at the user
            //   tier, could not start.
            // - Below the writer's tier there is no barrier. The workers that
            //   serve the higher tier never claim a lower-tier job, so a
            //   system-tier from-scratch pass waits for an all-priority worker
            //   to reach it behind every realm's system work, which after a
            //   deploy that reindexes every realm takes hours. A barrier would
            //   hold each save in the realm for all of that. Nothing bounds how
            //   long such a pass waits, since it needs both a free all-priority
            //   worker and an idle moment in the family. The worker that ran the
            //   last pass cannot claim it, and takes the next queued save the
            //   moment its completion commits. The completion wakes the other
            //   workers (`wakeRunnersForPendingExclusive`), so an idle
            //   all-priority worker races it for the family, but a busy one
            //   scans only when it frees up. An operator reindex published at
            //   the user tier is the way to run one on demand. This describes
            //   the deployed pools. Where a system-index worker runs (only the
            //   local development worker manager starts one), it can claim the
            //   pass too, but it also takes the family's user-tier writes, so
            //   the pass still needs an idle moment in the family.
            //
            // Jobs published without a family are all exclusive, each in a
            // family of its own group, so for them these reduce to the first
            // rule alone.
            //
            // The lane and family rules compare keys rather than the columns:
            // a missing group or family is spelled `NO_CONCURRENCY_GROUP_KEY`,
            // the key the advisory lock uses for it, so a job with no group is
            // a lane of its own here as it is to the lock and the coalescing
            // lookup. That keeps both sides of every `NOT IN` non-null — a
            // null in its subquery would make it match nothing, so one running
            // job with no group would stall every claim — and keeps each
            // subquery uncorrelated, so it is hashed once per claim rather
            // than rescanned per pending job.
            //
            // The writer-only rules — the tier-limited reach of a running
            // exclusive job, the barrier and the cap — apply only to a job that
            // fails the exclusive test, which a family-less job never does.
            `WITH
              pending_jobs AS (
                SELECT * FROM jobs j WHERE j.status='unfulfilled'
                  -- A held concurrency group's jobs stay pending rather than
                  -- being claimed, so a burst of same-group publishes has a
                  -- pending job to coalesce into (see the add-job-claim-holds
                  -- migration). Normally there is nothing to match, and a
                  -- lease its holder stops refreshing expires on its own. A
                  -- hold matches a job's group or its family, so a hold
                  -- naming a family holds every lane in it.
                  --
                  -- A hold only ever delays background work. Anything at the
                  -- user-initiated tier is on someone's critical path — a
                  -- publish does not report its realm ready until the render
                  -- it is waiting on lands, and that render is enqueued at
                  -- this tier precisely to say so — so a hold must not be
                  -- able to keep it waiting.
                  AND (j.priority >=`,
            param(userInitiatedPriority),
            `OR NOT EXISTS (
                    SELECT 1 FROM job_claim_holds h
                     WHERE (h.concurrency_group = j.concurrency_group
                            OR h.concurrency_group = j.lane_family)
                       AND h.expires_at > NOW()
                  ))
                  and j.priority >=`,
            param(this.#priority),
            // Only claim job types this runner has a handler for: a worker
            // that claims a type it can't run would finalize the job as
            // rejected, permanently discarding work a differently-configured
            // worker (e.g. a newer version mid rolling-deploy) could have
            // completed.
            `AND j.job_type IN (`,
            ...[...this.#handlers.keys()].flatMap((jobType, i) =>
              i === 0 ? [param(jobType)] : [',', param(jobType)],
            ),
            `)),
              valid_reservations AS (
                SELECT * FROM job_reservations WHERE locked_until > NOW() AND completed_at IS NULL
              ),
              active_jobs AS (
                SELECT DISTINCT j.id,
                       ${laneKey('j')} AS lane_key,
                       ${familyKey('j')} AS family_key,
                       ${isExclusiveLane('j')} AS exclusive,
                       j.priority AS priority
                  FROM jobs j, valid_reservations v WHERE v.job_id = j.id
              )
            SELECT j.* FROM pending_jobs j
              WHERE NOT EXISTS (
                SELECT 1 FROM valid_reservations v WHERE v.job_id = j.id
              )
              AND ${laneKey('j')} NOT IN (SELECT lane_key FROM active_jobs)
              AND (
                (${isExclusiveLane('j')} AND ${familyKey('j')} NOT IN (
                  SELECT family_key FROM active_jobs
                ))
                OR (NOT ${isExclusiveLane('j')}
                  -- A running exclusive job of the family holds a writer lane
                  -- back only from the writer's tier or above, the same line
                  -- the barrier below draws for a pending one. Spelled as two
                  -- uncorrelated sets rather than one correlated test of the
                  -- writer's tier, so both stay hashed once per claim: the
                  -- first set holds every writer back, and the second adds the
                  -- rest of the family's exclusive work for a system-tier
                  -- writer, which nothing outranks.
                  AND ${familyKey('j')} NOT IN (
                    SELECT a.family_key FROM active_jobs a
                     WHERE a.exclusive AND ${isUserInitiatedTier('a')}
                  )
                  AND (${isUserInitiatedTier('j')} OR ${familyKey('j')} NOT IN (
                    SELECT a.family_key FROM active_jobs a WHERE a.exclusive
                  ))
                  AND NOT EXISTS (
                    ${olderPendingExclusive()}
                       AND (${isUserInitiatedTier('p')}
                            OR NOT ${isUserInitiatedTier('j')})
                  )
                  AND (
                    SELECT COUNT(*) FROM active_jobs a
                     WHERE a.family_key = j.lane_family AND NOT a.exclusive
                  ) <`,
            param(this.#maxWriterLanesPerFamily),
            `)
              )
              ORDER BY j.created_at, j.id
              LIMIT 1`,
          ])) as unknown as JobsTable[];
          if (jobs.length === 0) {
            log.debug(`%s: found no work`, this.#workerId);
            await query(['ROLLBACK']);
            return;
          }
          let jobToRun = jobs[0];
          log.debug(
            `%s: found job to run, job id: %s`,
            this.#workerId,
            jobToRun.id,
          );

          await acquireLaneLocks(query, {
            concurrencyGroup: jobToRun.concurrency_group,
            laneFamily: jobToRun.lane_family ?? null,
          });

          let jobIsStillEligible = (await query([
            // queue_wait_ms is computed against the database clock — the same
            // clock that stamped created_at — so it needs no client-side
            // timestamp parsing (created_at arrives as a timezone-less string
            // on some adapters). wait_at_priority_ms is null unless a
            // coalesce join raised the job's priority.
            `SELECT j.id, (EXTRACT(EPOCH FROM (NOW() - j.created_at)) * 1000)::bigint AS queue_wait_ms,
                    (EXTRACT(EPOCH FROM (NOW() - j.priority_raised_at)) * 1000)::bigint AS wait_at_priority_ms
             FROM jobs j
             WHERE j.id =`,
            param(jobToRun.id),
            `AND j.status='unfulfilled'
             AND NOT EXISTS (
               SELECT 1 FROM job_reservations r
               WHERE r.job_id = j.id
                 AND r.locked_until > NOW()
                 AND r.completed_at IS NULL
             )
             FOR UPDATE`,
          ])) as {
            id: number;
            queue_wait_ms: number | string;
            wait_at_priority_ms: number | string | null;
          }[];
          if (jobIsStillEligible.length === 0) {
            await query(['ROLLBACK']);
            continue;
          }

          // Abandon the job after #maxReservationCount genuine attempts.
          // Count reservations that closed with a real verdict
          // (`completion_reason = 'completed'`), ones whose worker was
          // SIGKILLed while running the job (`'killed'`, usually the
          // container running out of memory), and still-open ones (NULL).
          // Reservations closed as `'interrupted'` or `'timeout-expired'`
          // (deploy, autoscaler, child crash, dropped PG connection) don't
          // count — the worker never had an uninterrupted shot at the job,
          // so re-trying isn't a failed attempt. A kill does count: a job
          // that exhausts its container's memory does so again on every
          // retry, and each time the kernel kills workers running other jobs
          // on that task too. An attempt that ran the child's own V8 heap out
          // after staging new rows (`'heap-exhausted'`) is counted on its own
          // against #maxHeapExhaustedCount instead: the next attempt resumes
          // from them, so it is progress, not a repeat. One that ran its heap
          // out before staging anything new
          // (`'heap-exhausted-without-progress'`) would repeat, so it counts
          // here.
          let [priorReservations] = (await query([
            `SELECT COUNT(*) FILTER (WHERE completion_reason IS NULL OR completion_reason IN ('completed', 'killed', 'heap-exhausted-without-progress'))::int as count,
                    COUNT(*) FILTER (WHERE completion_reason = 'killed')::int as killed,
                    COUNT(*) FILTER (WHERE completion_reason = 'heap-exhausted')::int as "heapExhausted",
                    COUNT(*) FILTER (WHERE completion_reason = 'heap-exhausted-without-progress')::int as "heapExhaustedWithoutProgress"
             FROM job_reservations
             WHERE job_id =`,
            param(jobToRun.id),
          ])) as unknown as {
            count: number;
            killed: number;
            heapExhausted: number;
            heapExhaustedWithoutProgress: number;
          }[];
          let heapCapHit =
            priorReservations.heapExhausted >= this.#maxHeapExhaustedCount;
          if (
            priorReservations.count >= this.#maxReservationCount ||
            heapCapHit
          ) {
            let killedNote =
              priorReservations.killed > 0
                ? `; the worker running it was killed ${priorReservations.killed} time(s), which usually means the job ran its container out of memory`
                : '';
            let noProgressNote =
              priorReservations.heapExhaustedWithoutProgress > 0
                ? `; ${priorReservations.heapExhaustedWithoutProgress} attempt(s) ran the worker's heap out before staging anything new`
                : '';
            // Lead with whichever cap tripped.
            let message = heapCapHit
              ? `Job abandoned after ${priorReservations.heapExhausted} attempts ran the worker's heap out (max=${this.#maxHeapExhaustedCount})`
              : `Job abandoned after ${priorReservations.count} failed attempts (max=${this.#maxReservationCount})${killedNote}${noProgressNote}`;
            await query([
              `UPDATE jobs SET `,
              ...separatedByCommas([
                [
                  `result =`,
                  param({
                    status: 500,
                    message,
                  }),
                ],
                [`status = 'rejected'`],
                [`finished_at = NOW()`],
              ]),
              `WHERE id =`,
              param(jobToRun.id),
            ] as Expression);
            await query([`NOTIFY jobs_finished`]);
            await query(['COMMIT']);
            log.info(
              `%s: abandoned job %s after %s prior reservations (max=%s)`,
              this.#workerId,
              jobToRun.id,
              priorReservations.count,
              this.#maxReservationCount,
            );
            continue;
          }

          // The handler's deadline. The lease outlives it by
          // LEASE_GRACE_SEC — see the constant — so the two do not expire
          // together.
          let effectiveTimeoutSec = Math.min(
            jobToRun.timeout,
            this.#maxTimeoutSec,
          );
          let leaseSec = effectiveTimeoutSec + LEASE_GRACE_SEC;
          let [{ id: jobReservationId }] = (await query([
            'INSERT INTO job_reservations (job_id, locked_until, worker_id) values (',
            ...separatedByCommas([
              [param(jobToRun.id)],
              ['(', param(leaseSec), ` || ' seconds')::interval + now()`],
              [param(this.#workerId)],
            ]),
            ') RETURNING id',
          ] as Expression)) as Pick<JobReservationsTable, 'id'>[];

          await query(['COMMIT']); // this should fail in the case of a concurrency conflict

          // Queue-wait rides at info so CI logs surface worker starvation:
          // with few (or one) workers, a long-running job serializes everything
          // behind it, and a large wait on a user-initiated job is the direct
          // signal of that — without it a stalled dequeue is indistinguishable
          // from slow job execution.
          //
          // A job that a coalesce join raised also reports how long it has
          // waited at its current priority. Without that, a sweep job that a
          // user's publish joined reads as a user who waited for the sweep's
          // whole age.
          let queueWaitMs = Number(jobIsStillEligible[0].queue_wait_ms);
          log.info(
            `%s: starting job %s (type=%s priority=%s group=%s family=%s) after %s`,
            this.#workerId,
            jobToRun.id,
            jobToRun.job_type,
            jobToRun.priority,
            jobToRun.concurrency_group,
            jobToRun.lane_family ?? jobToRun.concurrency_group,
            describeQueueWait(
              jobIsStillEligible[0].queue_wait_ms,
              jobIsStillEligible[0].wait_at_priority_ms,
              jobToRun.priority,
            ),
          );
          log.debug(
            `%s: claimed job %s, reservation %s`,
            this.#workerId,
            jobToRun.id,
            jobReservationId,
          );
          let newStatus: string;
          let result: PgPrimitive;
          try {
            log.debug(`%s: running %s`, this.#workerId, jobToRun.id);
            // The deadline is re-armed by every heartbeat, so it measures
            // time *without progress* rather than total runtime. A handler
            // that never heartbeats sees one deadline from the start, exactly
            // as before.
            let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
            let onDeadline: (() => void) | undefined;
            let armDeadline = () => {
              if (deadlineTimer) {
                clearTimeout(deadlineTimer);
              }
              deadlineTimer = setTimeout(() => {
                onDeadline?.();
              }, effectiveTimeoutSec * 1000);
              deadlineTimer.unref();
            };
            // Pushing `locked_until` out is a write, and progress arrives per
            // file — thousands of times on a large pass. Throttle it, but at a
            // fraction of the grace window rather than the whole of it: two
            // heartbeats can be a full deadline apart, so throttling on the
            // grace itself would let the gap between extensions reach exactly
            // the lease being written, leaving no margin at all. Half buys real
            // headroom at the same negligible write rate.
            let leaseExtensionIntervalMs = (LEASE_GRACE_SEC / 2) * 1000;
            let lastLeaseExtension = Date.now();
            let extendLease = () => {
              if (Date.now() - lastLeaseExtension < leaseExtensionIntervalMs) {
                return;
              }
              // Fire-and-forget on the pool rather than this loop's
              // connection, which is mid-transaction for the next claim. A
              // failed extension only costs the job its lease, which is the
              // pre-existing behaviour.
              void this.#pgClient
                .execute(
                  `UPDATE job_reservations
                     SET locked_until = (($1 || ' seconds')::interval + NOW())
                     WHERE id = $2 AND completed_at IS NULL`,
                  { bind: [String(leaseSec), jobReservationId] },
                )
                .then(() => {
                  // Stamped on completion rather than on the decision, so a
                  // slow write does not also suppress the next attempt for a
                  // further interval.
                  lastLeaseExtension = Date.now();
                })
                .catch((e: unknown) => {
                  log.warn(
                    `%s: could not extend lease for job %s: %s`,
                    this.#workerId,
                    jobToRun.id,
                    (e as Error)?.message ?? e,
                  );
                });
            };
            let jobStartedAt = Date.now();
            let stopObservingJob = this.#observeJob?.({
              jobId: jobToRun.id,
              jobType: jobToRun.job_type,
            });
            registerJobHeartbeat(jobReservationId, () => {
              armDeadline();
              extendLease();
            });
            armDeadline();

            // Watches the job row for a verdict this worker didn't write (see
            // RUNNING_JOB_STATUS_CHECK_MS). Reads on the pool, like the lease
            // extension, and skips a tick while the previous read is out.
            let onFinishedElsewhere: ((status: string) => void) | undefined;
            let statusCheckPending = false;
            let statusCheck = setInterval(() => {
              // A closed pool fails every read, so the check stops with it.
              if (this.#isDestroyed || this.#pgClient.isClosed) {
                clearInterval(statusCheck);
                return;
              }
              if (statusCheckPending) {
                return;
              }
              statusCheckPending = true;
              void this.#pgClient
                .execute(`SELECT status FROM jobs WHERE id = $1`, {
                  bind: [jobToRun.id],
                })
                .then((rows) => {
                  let status = rows[0]?.status;
                  if (status !== 'unfulfilled') {
                    onFinishedElsewhere?.(
                      typeof status === 'string' ? status : 'deleted',
                    );
                  }
                })
                .catch((e: unknown) => {
                  log.warn(
                    `%s: could not check the status of running job %s: %s`,
                    this.#workerId,
                    jobToRun.id,
                    (e as Error)?.message ?? e,
                  );
                })
                .finally(() => {
                  statusCheckPending = false;
                });
            }, RUNNING_JOB_STATUS_CHECK_MS);
            statusCheck.unref();

            let handler = this.runJob(jobToRun.job_type, jobToRun.args, {
              jobId: jobToRun.id,
              reservationId: jobReservationId,
              priority: jobToRun.priority,
              queueWaitMs: Number.isFinite(queueWaitMs) ? queueWaitMs : null,
              concurrencyGroup: jobToRun.concurrency_group,
              laneFamily: jobToRun.lane_family ?? null,
            });
            let handlerSettled = false;
            let markSettled = () => {
              handlerSettled = true;
            };
            handler.then(markSettled, markSettled);
            result = await Promise.race([
              handler,
              // We race the job so a promise that never resolves cannot hold
              // this worker hostage. What counts as "never resolves" is now
              // "made no progress for a whole deadline" — a job that keeps
              // heartbeating re-arms the timer and extends its lease, so a
              // long pass is bounded by going quiet rather than by taking
              // time. A job that goes quiet still loses the worker, which is
              // what puts a genuinely wedged handler in front of the
              // stuck-job watchdog.
              new Promise<'timeout'>((r) => {
                onDeadline = () => r('timeout');
              }),
              // A job finished elsewhere has nobody waiting for its result,
              // so the worker moves on, as it does at a deadline. The handler
              // is released rather than interrupted (see `releaseJob`): an
              // index or prerender pass stops at its next file and can't
              // commit (`Batch` refuses the commit of an attempt that no
              // longer holds its job), while any other handler runs on until
              // it settles, and what it does still lands.
              new Promise<never>((_, reject) => {
                onFinishedElsewhere = (status) =>
                  reject(
                    new JobFinishedElsewhere(
                      `job ${jobToRun.id} (type=${jobToRun.job_type} group=${jobToRun.concurrency_group}) became ${status} while its handler was running; the worker stops waiting for the handler after ${Math.round((Date.now() - jobStartedAt) / 1000)}s`,
                    ),
                  );
              }),
            ]).finally(() => {
              clearInterval(statusCheck);
              if (!handlerSettled) {
                releaseJob(jobReservationId);
                let forget = () => forgetReleasedJob(jobReservationId);
                handler.then(forget, forget);
              }
              // On the race, not on the handler. The timeout exists precisely
              // for a handler promise that never settles, so cleanup hung off
              // the handler would never run in the one case it matters — the
              // registry would retain the callback and its closures for every
              // wedged job, and late progress from an abandoned handler would
              // keep arming timers nobody is waiting on.
              unregisterJobHeartbeat(jobReservationId);
              clearTimeout(deadlineTimer);
              stopObservingJob?.();
            });
            if (result === 'timeout') {
              // The number is the silence window, not the elapsed time: a job
              // that keeps reporting progress can run far past it. Say so, and
              // carry the elapsed time, so a reader triaging this against the
              // job's `created_at` is not misled.
              throw new Error(
                `Timed-out after ${effectiveTimeoutSec}s without progress from job ${
                  jobToRun.id
                } (ran ${Math.round((Date.now() - jobStartedAt) / 1000)}s)`,
              );
            }
            newStatus = 'resolved';
          } catch (err: any) {
            if (err instanceof JobFinishedElsewhere) {
              // Not a failure of the job. Whatever finished it recorded its
              // verdict, so the one below is superseded and writes nothing.
              log.warn(`%s: %s`, this.#workerId, err.message);
              result = flattenErrorForJsonb(err);
              newStatus = 'rejected';
            } else {
              Sentry.captureException(err);
              // ECONNREFUSED typically means the upstream's port wasn't bound
              // when the job tried to reach it — common during boot, where
              // workers can come up before their upstream service. Log a
              // single line so a transient startup race doesn't bury genuine
              // job failures in stack-trace noise; Sentry still captures the
              // full error for deployed-environment visibility.
              let cause = err?.cause;
              if (
                err?.code === 'ECONNREFUSED' ||
                cause?.code === 'ECONNREFUSED'
              ) {
                let target =
                  cause?.address && cause?.port
                    ? `${cause.address}:${cause.port}`
                    : 'upstream';
                console.warn(
                  `job ${jobToRun.id} (${jobToRun.job_type}) failed: ECONNREFUSED to ${target}`,
                );
              } else {
                console.error(
                  `Error running job ${jobToRun.id}: jobType=${
                    jobToRun.job_type
                  } args=${JSON.stringify(jobToRun.args)}`,
                  err,
                );
              }
              result = flattenErrorForJsonb(err);
              newStatus = 'rejected';
            }
          }
          log.debug(
            `%s: finished %s as %s`,
            this.#workerId,
            jobToRun.id,
            newStatus,
          );
          let outcome = await finalizeJobVerdict(
            query,
            this.#workerId,
            jobToRun,
            jobReservationId,
            newStatus,
            result,
          );
          if (outcome.type !== 'committed') {
            // The verdict is gone either way. What must not also be lost is
            // the reservation: an open row whose lease has aged out is
            // indistinguishable, to the worker-manager watchdog, from a
            // worker wedged inside its handler — so it would reject this
            // job and kill this (healthy) worker up to a full lease later.
            await releaseJobReservation(
              query,
              this.#workerId,
              jobToRun.id,
              jobReservationId,
              outcome,
            );
            return;
          }
          log.debug(
            `%s: committed job completion, notified jobs_finished`,
            this.#workerId,
          );
          await wakeRunnersForPendingExclusive(query, this.#workerId, jobToRun);
        }
      } catch (e: any) {
        // Reachable for the claim transaction only — `finalizeJob` handles
        // its own serialization failures, because bailing out there loses a
        // verdict the handler already produced. A conflict while claiming
        // costs nothing: no handler has run, and the next poll re-claims.
        if (e.code === '40001') {
          log.debug(
            `%s: detected concurrency conflict, rolling back`,
            this.#workerId,
          );
          await query(['ROLLBACK']);
          return;
        }
        throw e;
      }
    });
  }

  async destroy() {
    this.#isDestroyed = true;
    if (this.#jobRunner) {
      await this.#jobRunner.shutDown();
    }
  }
}
