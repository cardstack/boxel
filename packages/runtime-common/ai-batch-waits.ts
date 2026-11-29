// The next pass of a run that waits on a batch of AI requests (ADR 030
// §1.2). A pass whose script waits on nothing but AI requests sends them as
// one batch, and the run waits (`waitAutomationRun` in `automation-runs.ts`):
// no job holds it and no tab runs it. Its latest `ai_batches` row is its
// schedule. Once the batch reaches a final status or its deadline passes,
// the minute tick makes the run pending again and enqueues its job, with
// what the first pass's job carried (kept with the run's journal), so the
// next pass's script starts as the first pass's did. The job's dedupe key is
// the run's own, so a run gets one job however many ticks see it due.
//
// A tick holds the automation's row while it makes the run pending and
// enqueues its job, as it does for a trigger's run, so a pause or a
// key-approval wait either lands first, and the run keeps waiting, or lands
// after and finds the run pending, which it puts back to waiting
// (`holdWaitedAutomationRuns`, ADR 030 §1.5). A run whose last pass found
// its batch completed but couldn't read its results waits until the batch's
// backoff has passed (`recordAIBatchUnreadable`), which grows with each such
// try. A resume makes the person who resumed each waiting run's identity
// (`resumeAutomation`) and then starts every such run that is due at once
// (`startResumedWaitingRuns`); the rest start as the tick finds them due.
// OpenRouter's completion webhook records its batch's final status and
// starts that run's next pass at once (`startAnsweredWaitingRun`); a lost
// webhook leaves it to the tick, which reads the status of every open batch
// a run waits on before it looks for due runs.
// Removing the automation cancels its waiting runs.
//
// A pending run whose job is lost is reconcile's to enqueue again or end
// (`automation-reconcile.ts`), as for any run.

import { AI_BATCH_FINAL_STATES } from './ai-batches.ts';
import type { AutomationJobInput } from './automation-run-command.ts';
import { logRunPlatformLine } from './automation-run-log.ts';
import type { DBAdapter } from './db.ts';
import { param, query, type Expression } from './expression.ts';
import { enqueueAutomationRunJob } from './jobs/run-command.ts';
import { ensureTrailingSlash } from './paths.ts';
import type { QueuePublisher } from './queue.ts';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

// How many due runs one query reads. The tick reads pages until none is
// left, so this bounds a query, not a tick.
export const WAITING_RUN_PAGE_SIZE = 100;

export interface WaitingRunOptions {
  queue: QueuePublisher;
  virtualNetwork: Pick<VirtualNetwork, 'toURLHref'>;
  // Unix seconds; the current time when absent.
  now?: number;
  pageSize?: number;
  // Called after each run handled.
  onProgress?: () => void;
  // Only this automation's runs.
  automationId?: RealmResourceIdentifier;
  // Only this run.
  runId?: string;
}

// What came of one waiting run that was due:
//
// - `started`: this call made the run pending and enqueued its job.
// - `held`: the automation was paused, began waiting for a key approval, or
//   the run left waiting, after the search read it; it stays as it is.
// - `failed`: starting the pass threw. The run stays waiting, and the next
//   tick tries again.
export type WaitingRunOutcome =
  | {
      kind: 'started';
      runId: string;
      batchId: string;
      automationId: RealmResourceIdentifier;
      jobId: number;
    }
  | {
      kind: 'held';
      runId: string;
      batchId: string;
      automationId: RealmResourceIdentifier;
    }
  | {
      kind: 'failed';
      runId: string;
      batchId: string;
      automationId: RealmResourceIdentifier;
      error: unknown;
    };

// Starts the next pass of every waiting run whose latest batch reached a
// final status, or whose deadline passed, by `now`, and whose automation is
// active, one run at a time, so one run's failure doesn't stop the rest.
export async function startDueWaitingRuns(
  dbAdapter: DBAdapter,
  options: WaitingRunOptions,
): Promise<WaitingRunOutcome[]> {
  let now = options.now ?? Math.floor(Date.now() / 1000);
  let pageSize = options.pageSize ?? WAITING_RUN_PAGE_SIZE;
  let outcomes: WaitingRunOutcome[] = [];
  // The last run read, by deadline and then id, so a run that failed isn't
  // read again in the same pass.
  let after: { deadline: string; runId: string } | undefined;
  for (;;) {
    let due = await dueRuns(dbAdapter, now, pageSize, after, options);
    for (let run of due) {
      try {
        outcomes.push(await startPass(dbAdapter, run, now, options));
      } catch (error) {
        outcomes.push({
          kind: 'failed',
          runId: run.runId,
          batchId: run.batchId,
          automationId: run.automationId,
          error,
        });
      }
      options.onProgress?.();
    }
    if (due.length < pageSize) {
      return outcomes;
    }
    let last = due[due.length - 1];
    after = { deadline: last.deadline, runId: last.runId };
  }
}

// Starts what a resume of `automationId` lets start at once: the next pass
// of each of its waiting runs whose batch is answered or whose deadline
// passed. Called once the resume has committed; a run this misses (the call
// fails) is the tick's to start.
export async function startResumedWaitingRuns(
  dbAdapter: DBAdapter,
  automationId: RealmResourceIdentifier,
  options: Omit<WaitingRunOptions, 'automationId'>,
): Promise<WaitingRunOutcome[]> {
  return await startDueWaitingRuns(dbAdapter, { ...options, automationId });
}

// Starts the next pass of one waiting run when its latest batch has reached
// a final status or passed its deadline, and its automation is active: what
// the completion webhook does once it has recorded the status of the batch
// it names. A delivery for an earlier batch of the run starts it only when
// its latest batch is due as well. A run this misses (the call fails, or the
// automation is paused) is the resume's or the tick's to start.
export async function startAnsweredWaitingRun(
  dbAdapter: DBAdapter,
  runId: string,
  options: Omit<WaitingRunOptions, 'runId' | 'automationId'>,
): Promise<WaitingRunOutcome[]> {
  return await startDueWaitingRuns(dbAdapter, { ...options, runId });
}

interface DueRun {
  runId: string;
  actsAs: string;
  trigger: string;
  slot: string;
  realm: RealmIdentifier;
  automationId: RealmResourceIdentifier;
  batchId: string;
  // ISO 8601.
  deadline: string;
  batchState: string;
  requestCount: number;
  // The `seconds` cap the payer agreed to, from the automation's caps
  // snapshot.
  secondsCap: number;
}

// Waiting runs of active automations whose latest batch reached a final
// status or whose deadline passed by `now`, and whose batch's backoff after
// an unreadable completion has passed, earliest deadline first.
async function dueRuns(
  dbAdapter: DBAdapter,
  now: number,
  limit: number,
  after: { deadline: string; runId: string } | undefined,
  { automationId, runId }: WaitingRunOptions,
): Promise<DueRun[]> {
  let nowISO = new Date(now * 1000).toISOString();
  let rows = await query(dbAdapter, [
    "SELECT r.id, r.acts_as, r.trigger, r.slot, r.realm, r.automation_id, b.batch_id, b.deadline, b.state AS batch_state, b.request_count, a.caps_snapshot ->> 'seconds' AS seconds_cap",
    'FROM automation_runs r JOIN automations a ON a.automation_id = r.automation_id',
    'JOIN LATERAL (SELECT * FROM ai_batches WHERE run_id = r.id ORDER BY submitted_at DESC LIMIT 1) b ON true',
    "WHERE r.state = 'waiting' AND",
    ...mayStart(),
    'AND (b.deadline <=',
    param(nowISO),
    '::timestamptz OR b.state IN (',
    ...AI_BATCH_FINAL_STATES.flatMap((state, index) => [
      ...(index > 0 ? [','] : []),
      param(state),
    ]),
    ')) AND (b.follow_up_retry_at IS NULL OR b.follow_up_retry_at <=',
    param(nowISO),
    '::timestamptz)',
    ...((automationId
      ? ['AND r.automation_id =', param(automationId)]
      : []) as Expression),
    ...((runId ? ['AND r.id =', param(runId), '::uuid'] : []) as Expression),
    ...(after
      ? [
          'AND (b.deadline, r.id) > (',
          param(after.deadline),
          '::timestamptz,',
          param(after.runId),
          '::uuid)',
        ]
      : []),
    'ORDER BY b.deadline, r.id LIMIT',
    param(limit),
  ]);
  return rows.map((row) => ({
    runId: String(row.id),
    actsAs: String(row.acts_as),
    trigger: String(row.trigger),
    slot: String(row.slot),
    realm: row.realm as RealmIdentifier,
    automationId: row.automation_id as RealmResourceIdentifier,
    batchId: String(row.batch_id),
    deadline: new Date(row.deadline as string).toISOString(),
    batchState: String(row.batch_state),
    requestCount: Number(row.request_count),
    secondsCap: Number(row.seconds_cap),
  }));
}

async function startPass(
  dbAdapter: DBAdapter,
  run: DueRun,
  now: number,
  { queue, virtualNetwork }: WaitingRunOptions,
): Promise<WaitingRunOutcome> {
  let { runId, batchId, automationId } = run;
  // Held until the run is pending and its job is enqueued, so a pause or a
  // key-approval wait can't land between reading the automation's state and
  // starting the pass (see the header).
  let started = await dbAdapter.withTransaction(async (txQuery) => {
    let [allowed] = await txQuery([
      'SELECT 1 FROM automations a WHERE a.automation_id =',
      param(automationId),
      'AND',
      ...mayStart(),
      'FOR UPDATE OF a',
    ]);
    if (!allowed) {
      return undefined;
    }
    let [pending] = await txQuery([
      "UPDATE automation_runs SET state = 'pending', reconciled_at = NULL WHERE id =",
      param(runId),
      "AND state = 'waiting' RETURNING id",
    ]);
    if (!pending) {
      return undefined;
    }
    let [journal] = await txQuery([
      'SELECT job_input FROM automation_run_journals WHERE run_id =',
      param(runId),
    ]);
    let input = jobInputOf(journal?.job_input, runId);
    return await enqueueAutomationRunJob(queue, {
      automationId,
      realmURL: ensureTrailingSlash(virtualNetwork.toURLHref(run.realm)),
      actsAs: run.actsAs,
      trigger: run.trigger,
      slot: run.slot,
      secondsCap: run.secondsCap,
      input,
    });
  });
  if (!started) {
    return { kind: 'held', runId, batchId, automationId };
  }
  let final = AI_BATCH_FINAL_STATES.includes(run.batchState);
  let pastDeadline = Date.parse(run.deadline) <= now * 1000;
  await logRunPlatformLine(
    dbAdapter,
    runId,
    {
      kind: 'trigger',
      level: 'info',
      message:
        final && run.batchState === 'completed'
          ? `Batch ${batchId} of ${run.requestCount} AI request${run.requestCount === 1 ? '' : 's'} completed, so the run goes on with its answers`
          : pastDeadline
            ? `Batch ${batchId} reached its deadline at ${run.deadline}, so the run goes on`
            : `Batch ${batchId} ended ${run.batchState}, so the run goes on`,
      data: {
        batch: batchId,
        state: run.batchState,
        deadline: run.deadline,
        actsAs: run.actsAs,
      },
    },
    started.id,
  );
  return { kind: 'started', runId, batchId, automationId, jobId: started.id };
}

// The job input a waiting run's first pass carried, kept with its journal,
// or, for a run whose journal kept none, a job that runs it as a trigger's.
function jobInputOf(value: unknown, runId: string): AutomationJobInput {
  let input = (
    typeof value === 'string' ? JSON.parse(value) : value
  ) as AutomationJobInput | null;
  return input
    ? { ...input, runId }
    : { runId, scheduledAt: new Date().toISOString(), dryRun: false };
}

// Whether an automation (aliased `a`) lets its waiting runs go on: it is
// neither paused nor waiting for a key approval.
function mayStart(): Expression {
  return ["a.state NOT IN ('paused', 'waiting-for-key-approval')"];
}
