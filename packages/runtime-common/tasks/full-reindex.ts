import type * as JSONTypes from 'json-typescript';
import type { Task, TaskArgs } from './index.ts';
import type { JobInfo } from '../worker.ts';

import {
  jobIdentity,
  fetchAllRealmsWithOwners,
  getMatrixUsername,
  isPublishedRealmAccount,
} from '../index.ts';
import { param, type Expression, type Querier } from '../expression.ts';
import { systemInitiatedIndexPriority } from '../jobs/indexing.ts';
import { isUserOfMatrixServer } from '../matrix-server-name.ts';
import {
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
  registerQueueJobDefinition,
} from '../queue.ts';

import { enqueueReindexRealmJob } from '../jobs/reindex-realm.ts';
import {
  finishedJobIdsOf,
  type FullReindexAdvanceArgs,
} from '../jobs/full-reindex-advance.ts';

export interface RealmReindexTarget extends JSONTypes.Object {
  realmUrl: string;
  realmUsername: string;
}

interface FullReindexArgs {
  realmUrls: string[];
  // False when the system starts the sweep on its own, after a deploy or from
  // an operator's dashboard: each realm's pass then announces nothing to its
  // subscribers (see `fromScratchAnnounces`). True when absent.
  realmEvents?: boolean;
}

// What one advance did to one open sweep.
export interface FullReindexSweepProgress extends JSONTypes.Object {
  sweepId: number;
  // From-scratch passes this advance queued.
  queued: number;
  // Realms whose pass or render job may still be running.
  inFlight: number;
  // Realms the sweep has yet to queue.
  remaining: number;
  finished: boolean;
}

export interface FullReindexAdvanceResult extends JSONTypes.Object {
  sweeps: FullReindexSweepProgress[];
}

export { fullReindex, fullReindexAdvance };

// A full reindex records the sweep and queues its first few realms, so it
// takes milliseconds. The budget is generous anyway: a long lease delays only
// the next job in `full-reindex-group`, which no other job type uses. The
// sweep's advances run in a group of their own (see
// `FULL_REINDEX_ADVANCE_CONCURRENCY_GROUP`).
//
// A worker clamps any declared timeout to its own ceiling, so raising this
// above `FROM_SCRATCH_JOB_TIMEOUT_SEC` would silently have no effect.
export const FULL_REINDEX_JOB_TIMEOUT_SEC = 30 * 60;

// How many realms a sweep keeps in flight at once. A realm is in flight from
// when its from-scratch pass is queued until that pass and the render job it
// spawned have both ended. Other system-tier work waits behind about this many
// of the sweep's jobs rather than behind the whole fleet.
const DEFAULT_FULL_REINDEX_SWEEP_CONCURRENCY = 20;

function fullReindexSweepConcurrency(): number {
  let configured = Number(
    (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env?.FULL_REINDEX_SWEEP_CONCURRENCY,
  );
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_FULL_REINDEX_SWEEP_CONCURRENCY;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function getRealmUrls(args: unknown): string[] {
  if (!isObjectLike(args)) {
    return [];
  }
  let urls = args.realmUrls;
  if (!Array.isArray(urls)) {
    return [];
  }
  return urls.filter((url): url is string => typeof url === 'string');
}

function chooseFullReindexCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates } = context;
  // A sweep merges only with one that makes the same choice about announcing:
  // its realms' passes either all announce or all don't, and a merged sweep
  // would impose one sweep's choice on the other's realms.
  let twin = candidates.find(
    (candidate) =>
      candidate.jobType === incoming.jobType &&
      announcesSweep(candidate.args) === announcesSweep(incoming.args),
  );
  if (!twin) {
    return { type: 'insert' };
  }
  // Post-deployment hooks fire on every realm-server instance. Two concurrent
  // enqueues converge into one full-reindex with the union of realmUrls so we
  // don't double the per-deploy reindex cost.
  let merged = [
    ...new Set([...getRealmUrls(twin.args), ...getRealmUrls(incoming.args)]),
  ];
  return {
    type: 'join',
    jobId: twin.id,
    update: {
      priority: Math.max(twin.priority, incoming.priority),
      timeout: Math.max(twin.timeout, incoming.timeout),
      args: {
        ...(isObjectLike(twin.args) ? twin.args : {}),
        ...(isObjectLike(incoming.args) ? incoming.args : {}),
        realmUrls: merged,
      },
    },
  };
}

function announcesSweep(args: unknown): boolean {
  return !(isObjectLike(args) && args.realmEvents === false);
}

registerQueueJobDefinition({
  jobType: 'full-reindex',
  coalesce: chooseFullReindexCoalesceDecision,
});

// A Postgres array literal of job ids, which are integers and so need no
// quoting.
function intArray(values: number[]): string {
  return `{${values.join(',')}}`;
}

function jsonArray(values: string[]): Expression {
  return [
    'ARRAY(SELECT jsonb_array_elements_text(',
    param(JSON.stringify(values)),
    '::jsonb))',
  ];
}

// Records a sweep of `realmUrls`, or merges them into the open sweep that
// makes the same choice about announcing, and returns the sweep's id.
//
// Merging keeps the realms the open sweep has already queued and replaces the
// rest of its list with the incoming urls, in the order they arrived,
// followed by any realm the open sweep had yet to queue that the incoming
// list leaves out. A realm the open sweep already queued is queued again: its
// pass may have run before whatever started this sweep, such as a deploy of
// new code. Workers claim jobs within a priority pool in arrival order, so the
// sweep's order is the order its passes run in. `getFullReindexRealmUrls`
// sorts the dependency-root realms to the front for that reason, and putting
// the incoming urls first keeps them there: a base realm the new deploy needs
// reindexed runs next, not after every realm the open sweep had left.
async function startOrMergeFullReindexSweep(
  dbAdapter: TaskArgs['dbAdapter'],
  realmUrls: string[],
  realmEvents: boolean,
): Promise<number> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [open] = (await txQuery([
      'SELECT id, realm_urls, next_index FROM full_reindex_sweeps WHERE finished_at IS NULL AND realm_events =',
      param(realmEvents),
      'FOR UPDATE',
    ])) as { id: number; realm_urls: string[]; next_index: number }[];
    if (!open) {
      let [inserted] = (await txQuery([
        'INSERT INTO full_reindex_sweeps (realm_urls, realm_events) VALUES (',
        ...jsonArray([...new Set(realmUrls)]),
        ',',
        param(realmEvents),
        ') RETURNING id',
      ])) as { id: number }[];
      return inserted.id;
    }
    let remaining = [
      ...new Set([...realmUrls, ...open.realm_urls.slice(open.next_index)]),
    ];
    await txQuery([
      'UPDATE full_reindex_sweeps SET realm_urls = realm_urls[1:',
      param(open.next_index),
      '] ||',
      ...jsonArray(remaining),
      'WHERE id =',
      param(open.id),
    ]);
    return open.id;
  });
}

// The realms of `inFlight` whose work may still be running: the from-scratch
// pass the sweep queued, or a render job that pass spawned, is still
// `unfulfilled`. A render job names the pass that spawned it in
// `spawningIndexPasses`, which survives its coalescing with other render jobs.
// The jobs of `finishedJobIds` count as ended (see `FullReindexAdvanceArgs`).
async function stillInFlight(
  txQuery: Querier,
  inFlight: number[],
  finishedJobIds: number[],
): Promise<number[]> {
  if (inFlight.length === 0) {
    return [];
  }
  let rows = (await txQuery([
    `SELECT j.id::text AS job_id FROM jobs j
      WHERE j.status = 'unfulfilled' AND j.id = ANY(`,
    param(intArray(inFlight)),
    '::integer[]) AND NOT (j.id = ANY(',
    param(intArray(finishedJobIds)),
    `::integer[]))
     UNION
     SELECT p->>'jobId' AS job_id
       FROM jobs j,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(j.args->'spawningIndexPasses') = 'array'
                   THEN j.args->'spawningIndexPasses' ELSE '[]'::jsonb END) AS p
      WHERE j.job_type = 'prerender_html'
        AND j.status = 'unfulfilled'
        AND NOT (j.id = ANY(`,
    param(intArray(finishedJobIds)),
    `::integer[])) AND p->>'jobId' = ANY(`,
    param(intArray(inFlight)),
    '::text[])',
  ])) as { job_id: string }[];
  let open = new Set(rows.map((row) => Number(row.job_id)));
  return inFlight.filter((jobId) => open.has(jobId));
}

// The user a realm's pass runs as, or null for a realm the sweep skips.
function reindexTargetFor(
  realmUrl: string,
  ownerMap: Map<string, string>,
  matrixServerName: string,
  log: TaskArgs['log'],
  jobInfo: JobInfo | undefined,
): RealmReindexTarget | null {
  let ownerUserId = ownerMap.get(realmUrl);
  if (!ownerUserId) {
    log.warn(
      `${jobIdentity(jobInfo)} skipping realm without owner: ${realmUrl}`,
    );
    return null;
  }
  // A realm owned only by its own published-realm account is not swept.
  if (isPublishedRealmAccount(ownerUserId, matrixServerName)) {
    return null;
  }
  // An indexing job names the user it runs as by localpart, which the worker
  // qualifies with its own server name. For an owner on another homeserver
  // that would name a different account, so the realm is skipped.
  if (!isUserOfMatrixServer(ownerUserId, matrixServerName)) {
    log.warn(
      `${jobIdentity(jobInfo)} skipping realm whose owner is on another homeserver: ${realmUrl}`,
    );
    return null;
  }
  return {
    realmUrl,
    // The owner is on the worker's server, so the worker qualifies this
    // localpart back to the owner's id.
    realmUsername: getMatrixUsername(ownerUserId),
  };
}

// Moves every open sweep forward: drops the realms whose work has ended, then
// queues the next realms' from-scratch passes until the sweep has its
// concurrency's worth in flight, and marks a sweep finished once it has
// queued every realm and none is in flight. Each sweep's row stays locked
// until its step is recorded, so two advances never queue the same realm.
//
// The passes are queued in the sweep's order. A realm skipped for its owner
// takes no slot.
export async function advanceFullReindexSweeps(
  {
    dbAdapter,
    queuePublisher,
    log,
    matrixServerName,
  }: Pick<
    TaskArgs,
    'dbAdapter' | 'queuePublisher' | 'log' | 'matrixServerName'
  >,
  {
    finishedJobIds = [],
    jobInfo,
  }: { finishedJobIds?: number[]; jobInfo?: JobInfo } = {},
): Promise<FullReindexSweepProgress[]> {
  let concurrency = fullReindexSweepConcurrency();
  return await dbAdapter.withTransaction(async (txQuery) => {
    let sweeps = (await txQuery([
      'SELECT id, realm_urls, next_index, in_flight, realm_events FROM full_reindex_sweeps WHERE finished_at IS NULL ORDER BY id FOR UPDATE',
    ])) as {
      id: number;
      realm_urls: string[];
      next_index: number;
      in_flight: number[];
      realm_events: boolean;
    }[];
    let ownerMap: Map<string, string> | undefined;
    let progress: FullReindexSweepProgress[] = [];
    for (let sweep of sweeps) {
      let inFlight = await stillInFlight(
        txQuery,
        sweep.in_flight,
        finishedJobIds,
      );
      let nextIndex = sweep.next_index;
      let queued = 0;
      while (
        inFlight.length < concurrency &&
        nextIndex < sweep.realm_urls.length
      ) {
        let realmUrl = sweep.realm_urls[nextIndex++];
        ownerMap ??= new Map(
          (await fetchAllRealmsWithOwners(dbAdapter, matrixServerName)).map(
            (r) => [r.realm_url, r.owner_user_id],
          ),
        );
        let target = reindexTargetFor(
          realmUrl,
          ownerMap,
          matrixServerName,
          log,
          jobInfo,
        );
        if (!target) {
          continue;
        }
        try {
          let job = await enqueueReindexRealmJob(
            realmUrl,
            target.realmUsername,
            queuePublisher,
            dbAdapter,
            systemInitiatedIndexPriority(realmUrl),
            {
              clearLastModified: true,
              realmEvents: sweep.realm_events,
              fullReindexSweepId: sweep.id,
            },
          );
          // A pass that joined one already queued or running for the realm
          // returns that job, whose work stands in for the sweep's.
          if (!inFlight.includes(job.id)) {
            inFlight.push(job.id);
          }
          queued++;
        } catch (error: any) {
          log.error(
            `${jobIdentity(jobInfo)} failed to enqueue from-scratch job for ${realmUrl}`,
            error,
          );
        }
      }
      let finished =
        nextIndex >= sweep.realm_urls.length && inFlight.length === 0;
      await txQuery([
        'UPDATE full_reindex_sweeps SET next_index =',
        param(nextIndex),
        ', in_flight =',
        param(intArray(inFlight)),
        `::integer[], finished_at = ${finished ? 'now()' : 'NULL'} WHERE id =`,
        param(sweep.id),
      ]);
      log.info(
        `${jobIdentity(jobInfo)} full reindex sweep ${sweep.id}: queued ${queued}, ${inFlight.length} in flight, ${sweep.realm_urls.length - nextIndex} to go${finished ? ', finished' : ''}`,
      );
      progress.push({
        sweepId: sweep.id,
        queued,
        inFlight: inFlight.length,
        remaining: sweep.realm_urls.length - nextIndex,
        finished,
      });
    }
    return progress;
  });
}

const fullReindex: Task<FullReindexArgs, void> = (taskArgs) =>
  async function (args) {
    let { log, reportStatus, dbAdapter } = taskArgs;
    let { jobInfo, realmUrls, realmEvents } = args;
    log.debug(
      `${jobIdentity(jobInfo)} starting reindex-all for job: ${JSON.stringify(args)}`,
    );
    reportStatus(jobInfo, 'start');
    let sweepId = await startOrMergeFullReindexSweep(
      dbAdapter,
      realmUrls,
      realmEvents !== false,
    );
    log.info(
      `${jobIdentity(jobInfo)} full reindex of ${realmUrls.length} realms is in sweep ${sweepId}`,
    );
    await advanceFullReindexSweeps(taskArgs, { jobInfo });
    reportStatus(jobInfo, 'finish');
  };

const fullReindexAdvance: Task<
  FullReindexAdvanceArgs,
  FullReindexAdvanceResult
> = (taskArgs) =>
  async function (args) {
    let { jobInfo } = args;
    taskArgs.reportStatus(jobInfo, 'start');
    let sweeps = await advanceFullReindexSweeps(taskArgs, {
      finishedJobIds: finishedJobIdsOf(args),
      jobInfo,
    });
    taskArgs.reportStatus(jobInfo, 'finish');
    return { sweeps };
  };
