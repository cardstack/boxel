import {
  AI_BATCH_HOLD_SECONDS,
  claimStoppedAIBatchSubmits,
  isFinalAIBatchState,
  listUnsettledAIBatches,
  listWaitingOpenAIBatches,
  logger,
  recordAIBatchSettled,
  recordAIBatchSettleRead,
  recordAIBatchState,
  recordAIBatchWaitingCheck,
  type AIBatch,
  type AIBatchSubmit,
  type AIBatchSettlement,
  type AIBatchSettlementResult,
  type AIBatchWaitingCheckResult,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  chargeAIBatch,
  type AIBatchChargeResult,
} from '@cardstack/billing/ai-billing';
import * as Sentry from '@sentry/node';
import { outboundLogContext } from './proxy-forward.ts';
import { currentPricing, type Pricing } from './pricing.ts';
import { settleAutomationRunAIRequest } from './automation-ai-spending.ts';
import {
  callOpenRouterBatchAPI,
  openRouterBatchURL,
  readOpenRouterBatch,
  type OpenRouterBatchCall,
} from './openrouter-batches.ts';

const log = logger('ai-batch-settle');

// The most unsettled batches one pass reads. The rest wait for the next pass,
// the ones read longest ago first.
const MAX_BATCHES_PER_PASS = 500;

// How long past its `answerBy` a batch submit's record may stay open before
// the settle job takes it for a submit cut off by a process stop. The handler
// records `answerBy` from its own outbound total timeout, so this holds
// whatever that timeout is set to, and a handler still alive has given up
// waiting and closed the record well before it.
export const STOPPED_SUBMIT_GRACE_MS = 20 * 60 * 1000;

// The most stopped submits one pass reports. The rest are the next pass's.
const MAX_STOPPED_SUBMITS_PER_PASS = 100;

// The batch settle job (ADR 030 §1.4). Each pass reads every unsettled batch
// from OpenRouter, records its status, and settles each one that has ended.
// Settling bills the batch once, to the person its run acted as, at the cost
// OpenRouter reported, or at the estimate made at submit when OpenRouter
// reported none, as a `batched_ai` charge naming its run and batch. It then
// settles the batch's reservation on the run's AI spending cap with what the
// batch was billed, and records the batch as settled. Each step is safe to
// repeat, so a pass that stops partway is finished by the next one without
// billing twice.
//
// A pass works only from `ai_batches` rows, never from OpenRouter's batch
// list. OpenRouter lists every batch in the workspace of the key that asks,
// whichever key submitted it, and nothing in a listed batch says which server
// submitted it, so a listed batch with no row here is taken to be another
// environment's. A submit whose outcome is unknown is reported to Sentry when
// it happens (the `ai-batch-submit` tag), with what an operator needs to
// record its batch. A submit cut off by a process stop is found from its own
// environment's records instead: the submit handler records each submit
// before sending it (`ai_batch_submits`), and each pass reports, with the
// same tag, every record more than `STOPPED_SUBMIT_GRACE_MS` past the time
// its handler would have stopped waiting that it never closed, and whose
// batch has no row.
//
// `onProgress` is called after each batch, so the job can tell the queue it
// is still making progress.
//
// A batch OpenRouter no longer has results for (a `410`, 30 days after it
// was submitted) is settled at its estimate. A batch OpenRouter doesn't know
// (`404`), or one it can't answer for, stays unsettled and is read again by
// the next pass.
//
// Each charge records the pricing version this process checked at startup,
// read when the pass starts (`settleAIBatches` takes another `pricing`). A
// batch is billed at its provider's cost with no margin whatever the version,
// so a process whose pricing check failed still settles every batch and
// records no version.
export function aiBatchSettlementFor(dbAdapter: DBAdapter): AIBatchSettlement {
  return {
    settle: (opts) => settleAIBatches(dbAdapter, opts),
    checkWaiting: (opts) => checkWaitingAIBatches(dbAdapter, opts),
  };
}

// The most open batches one check reads. A batch left for a later check
// still goes on by its deadline, and the check reads the batches it tried
// longest ago first, so every batch takes its turn.
const MAX_WAITING_BATCHES_PER_CHECK = 100;

// How a check is bounded, so an OpenRouter that is slow or unreachable costs
// the minute tick seconds, not minutes: each read gives up after
// `readTimeoutMs`, `concurrency` reads run at once, and no read starts once
// `budgetMs` has passed since the check began. The batches it didn't reach
// are the next check's.
export const WAITING_CHECK_READ_TIMEOUT_MS = 10_000;
export const WAITING_CHECK_BUDGET_MS = 20_000;
export const WAITING_CHECK_CONCURRENCY = 5;

// The minute tick's backstop for OpenRouter's completion webhook (ADR 030
// §1.2): reads the status of each open batch a run waits on and records it.
// The tick then starts the next pass of each run whose batch reads as ended
// (`startDueWaitingRuns`), so while OpenRouter answers, a lost webhook delays
// a run by about a minute, and never past its batch's deadline. Every
// attempt is recorded (`recordAIBatchWaitingCheck`), whatever comes of it.
// It records the status only; billing is the settle job's.
export async function checkWaitingAIBatches(
  dbAdapter: DBAdapter,
  {
    now = new Date(),
    onProgress = () => {},
    readTimeoutMs = WAITING_CHECK_READ_TIMEOUT_MS,
    budgetMs = WAITING_CHECK_BUDGET_MS,
    concurrency = WAITING_CHECK_CONCURRENCY,
  }: {
    now?: Date;
    onProgress?: () => void;
    readTimeoutMs?: number;
    budgetMs?: number;
    concurrency?: number;
  } = {},
): Promise<AIBatchWaitingCheckResult> {
  let result: AIBatchWaitingCheckResult = { ended: 0, open: 0, failed: 0 };
  let batches = await listWaitingOpenAIBatches(dbAdapter, {
    now,
    limit: MAX_WAITING_BATCHES_PER_CHECK,
  });
  let stopAt = Date.now() + budgetMs;
  let next = 0;
  let reader = async () => {
    while (next < batches.length && Date.now() < stopAt) {
      let batch = batches[next++];
      try {
        result[await checkWaitingAIBatch(dbAdapter, batch, readTimeoutMs)]++;
      } catch (error) {
        result.failed++;
        log.error(`could not check batch ${batch.batchId}:`, error);
      }
      onProgress();
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, () => reader()),
  );
  if (next < batches.length) {
    log.warn(
      `read ${next} of ${batches.length} waiting runs' open batches within ${budgetMs} ms; the rest are the next check's`,
    );
  }
  return result;
}

async function checkWaitingAIBatch(
  dbAdapter: DBAdapter,
  batch: AIBatch,
  readTimeoutMs: number,
): Promise<'ended' | 'open' | 'failed'> {
  await recordAIBatchWaitingCheck(dbAdapter, batch.batchId);
  let answer = await callOpenRouterBatchAPI(dbAdapter, {
    url: openRouterBatchURL(batch.batchId),
    method: 'GET',
    signal: AbortSignal.timeout(readTimeoutMs),
  });
  let read =
    answer.kind === 'answered' && answer.status >= 200 && answer.status < 300
      ? readOpenRouterBatch(answer.json)
      : undefined;
  if (!read || read.id !== batch.batchId) {
    log.warn(
      `could not read the status of batch ${batch.batchId}, which run ${batch.runId} waits on: ${answer.kind === 'answered' ? `OpenRouter answered ${answer.status}` : describeUnanswered(answer)}`,
    );
    return 'failed';
  }
  let recorded = await recordAIBatchState(dbAdapter, batch.batchId, {
    state: read.status,
    expiresAt: read.expiresAt,
    finalizedAt: read.finalizedAt,
  });
  return recorded && isFinalAIBatchState(recorded.state) ? 'ended' : 'open';
}

export async function settleAIBatches(
  dbAdapter: DBAdapter,
  {
    now = new Date(),
    onProgress = () => {},
    pricing = currentPricing,
  }: {
    now?: Date;
    onProgress?: () => void;
    pricing?: () => Pricing | undefined;
  } = {},
): Promise<AIBatchSettlementResult> {
  let result: AIBatchSettlementResult = {
    settled: 0,
    open: 0,
    failed: 0,
  };
  try {
    await reportStoppedSubmits(dbAdapter, now);
  } catch (error) {
    log.error('could not look for batch submits cut off by a stop:', error);
    Sentry.captureException(error);
  }
  let pricingVersion = pricing()?.version;
  let batches = await listUnsettledAIBatches(dbAdapter, {
    limit: MAX_BATCHES_PER_PASS,
  });
  for (let batch of batches) {
    try {
      let outcome = await settleAIBatch(dbAdapter, batch, pricingVersion);
      result[outcome]++;
    } catch (error) {
      result.failed++;
      log.error(`could not settle batch ${batch.batchId}:`, error);
      Sentry.captureException(error, { extra: { batchId: batch.batchId } });
    }
    onProgress();
  }
  return result;
}

// Reports each batch submit cut off by a process stop: the submit was sent,
// and the handler never learned its outcome, so a batch may exist that the
// platform pays for and nothing bills. Each is reported once, as an
// `outcome-unknown` submit, with what an operator needs to find the batch in
// OpenRouter and record it.
async function reportStoppedSubmits(dbAdapter: DBAdapter, now: Date) {
  let stopped = await claimStoppedAIBatchSubmits(dbAdapter, {
    answeredBefore: new Date(now.getTime() - STOPPED_SUBMIT_GRACE_MS),
    forgetBefore: new Date(now.getTime() - AI_BATCH_HOLD_SECONDS * 1000),
    limit: MAX_STOPPED_SUBMITS_PER_PASS,
  });
  for (let submit of stopped) {
    reportStoppedSubmit(submit);
  }
}

function reportStoppedSubmit(submit: AIBatchSubmit) {
  let message = `batch submit outcome unknown for run ${submit.runId} (acting as ${submit.actsAs}, ${submit.requestCount} requests to ${submit.model}, estimated at ${submit.estimatedUsd} USD): the realm server stopped before it learned the outcome of the submit it sent at ${submit.sentAt}, so OpenRouter may have accepted a batch that nothing records`;
  log.error(message);
  Sentry.captureMessage(message, {
    level: 'error',
    tags: { 'ai-batch-submit': 'outcome-unknown' },
    extra: {
      runId: submit.runId,
      actsAs: submit.actsAs,
      realm: submit.realm,
      automationId: submit.automationId,
      model: submit.model,
      requestCount: submit.requestCount,
      estimatedUsd: submit.estimatedUsd,
      runAIReservation: submit.runAIReservation,
      sentAt: submit.sentAt,
    },
  });
}

async function settleAIBatch(
  dbAdapter: DBAdapter,
  batch: AIBatch,
  pricingVersion: string | undefined,
): Promise<'settled' | 'open' | 'failed'> {
  await recordAIBatchSettleRead(dbAdapter, batch.batchId);
  let answer = await callOpenRouterBatchAPI(dbAdapter, {
    url: openRouterBatchURL(batch.batchId),
    method: 'GET',
  });
  if (answer.kind !== 'answered') {
    log.warn(
      `could not read batch ${batch.batchId} from OpenRouter: ${describeUnanswered(answer)}`,
    );
    return 'failed';
  }
  let { status, json } = answer;
  if (status === 410) {
    // OpenRouter deletes a batch's results 30 days after it was submitted,
    // long after it ended. What it cost is no longer readable, so it is
    // billed at its estimate.
    await settle(dbAdapter, batch, undefined, pricingVersion);
    return 'settled';
  }
  // A 402 answers with the batch when the platform's OpenRouter balance
  // can't cover the cost it finalized at; the batch has still ended.
  let read =
    (status >= 200 && status < 300) || status === 402
      ? readOpenRouterBatch(json)
      : undefined;
  if (!read || read.id !== batch.batchId) {
    let message = `OpenRouter answered ${status} for batch ${batch.batchId}${read ? ` with batch ${read.id}` : ''}, so it stays unsettled`;
    if (status === 404) {
      // A batch the platform recorded and OpenRouter doesn't know. The
      // unsettled batch alert finds it if it stays this way.
      log.error(message);
    } else {
      log.warn(message);
    }
    return 'failed';
  }
  if (status === 402) {
    log.error(
      `OpenRouter withholds batch ${batch.batchId}'s results: its cost exceeds the platform's OpenRouter balance`,
    );
  }
  let recorded = await recordAIBatchState(dbAdapter, batch.batchId, {
    state: read.status,
    expiresAt: read.expiresAt,
    finalizedAt: read.finalizedAt,
  });
  if (!recorded || !isFinalAIBatchState(recorded.state)) {
    return 'open';
  }
  if (status === 402 && read.costUsd === null) {
    // The batch ended and OpenRouter will report its cost once the balance
    // is topped up, so it isn't billed at the estimate yet.
    return 'open';
  }
  await settle(dbAdapter, recorded, read.costUsd ?? undefined, pricingVersion);
  return 'settled';
}

// Bills a batch that has ended: `reportedUsd` when OpenRouter reported a
// cost, otherwise the estimate made at submit. The charge records
// `pricingVersion` when the pass has one.
async function settle(
  dbAdapter: DBAdapter,
  batch: AIBatch,
  reportedUsd: number | undefined,
  pricingVersion: string | undefined,
) {
  let estimated = reportedUsd === undefined;
  let usd = reportedUsd ?? batch.estimatedUsd;
  let charged = await chargeAIBatch(dbAdapter, {
    payer: batch.actsAs,
    charge: {
      kind: 'batched_ai',
      realm: batch.realm,
      runId: batch.runId,
      batchId: batch.batchId,
      ...(pricingVersion ? { pricingVersion } : {}),
    },
    usd,
    estimated,
  });
  if (charged === 'no-payer') {
    let message = `batch ${batch.batchId} is billed to ${batch.actsAs}, who has no users row, so its ${usd} USD is not charged`;
    log.error(message);
    Sentry.captureMessage(message, {
      level: 'error',
      extra: { batchId: batch.batchId, runId: batch.runId, usd },
    });
  }
  // The run's row may be gone with its realm; settling then changes nothing.
  await settleAutomationRunAIRequest(dbAdapter, {
    runId: batch.runId,
    reservationId: batch.runAIReservation,
    costInUsd: usd,
  });
  await recordAIBatchSettled(dbAdapter, batch.batchId, { usd, estimated });
  log.info(
    `settled batch ${batch.batchId} of run ${batch.runId} (${batch.state}): billed ${usd} USD to ${batch.actsAs}${estimated ? ' at its estimate, since OpenRouter reported no cost' : ''}; ${describeCharge(charged)}`,
  );
}

function describeUnanswered(
  answer: Exclude<OpenRouterBatchCall, { kind: 'answered' }>,
): string {
  if (answer.kind === 'no-key') {
    return 'no system key covers the batches URL';
  }
  return `${answer.failure?.message ?? String(answer.error)}${outboundLogContext(answer.error, answer.call)}`;
}

function describeCharge(charged: AIBatchChargeResult): string {
  switch (charged) {
    case 'charged':
      return 'charged';
    case 'already-charged':
      return 'already charged';
    case 'nothing-to-charge':
      return "nothing charged: the payer's balance held nothing, or the cost rounds to no credit";
    case 'no-payer':
      return 'nothing charged: no payer';
  }
}
