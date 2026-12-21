// The batch record: one `ai_batches` row per batch of AI requests an
// automation run submits to OpenRouter's Batch API (ADR 030). Submitting a
// batch charges nothing, because OpenRouter reports a batch's cost only once
// it ends. A batch can't be canceled, so every batch is billed later, from its
// row, to the person its run acted as, by the settle job once it ends.

import { MANUAL_RUN_TRIGGER } from './automation-declaration.ts';
import {
  runAICommitted,
  runCreditHoldCounts,
  type CreditHold,
} from './automation-runs.ts';
import { CREDITS_PER_USD } from './constants.ts';
import type { DBAdapter } from './db.ts';
import {
  param,
  query,
  separatedByCommas,
  type Expression,
  type Querier,
} from './expression.ts';
import type { PgPrimitive } from './index.ts';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from './realm-identifiers.ts';

// The statuses after which OpenRouter does no more work on a batch. A batch in
// any other status is still open.
export const AI_BATCH_FINAL_STATES: readonly string[] = [
  'completed',
  'failed',
  'expired',
  'cancelled',
];

export interface AIBatch {
  // OpenRouter's id for the batch.
  batchId: string;
  // The run that submitted it, and the Matrix user id that run acted as,
  // whom the batch is billed to.
  runId: string;
  actsAs: string;
  realm: RealmIdentifier;
  automationId: RealmResourceIdentifier;
  model: string;
  requestCount: number;
  // The run milestone the run was in when its pass sent the batch. Null on a
  // batch recorded without one.
  milestone: string | null;
  // The most the batch can cost, in USD: each request's input and
  // output-token limit at the model's listed batch price.
  estimatedUsd: number;
  // The reservation the batch holds on the submitting run's AI spending cap,
  // its requests' worst case at the batch price plus their worst case at the
  // normal price (ADR 067 §1.1), for the settle job to settle when the batch
  // ends.
  runAIReservation: string;
  // The credits that reservation holds. Null on a row recorded without them
  // (see `creditsHeldByUnsettledAIBatches` for what such a row holds).
  reservedCredits: number | null;
  // How long the submitting script waits for the results.
  deadline: string;
  // When OpenRouter says its provider stops working on the batch, if it
  // gives a time.
  expiresAt: string | null;
  // OpenRouter's status for the batch as last read, and when.
  state: string;
  stateReadAt: string;
  submittedAt: string;
  // When the batch reached a final status: OpenRouter's `finalized_at` when
  // it reports one, otherwise when a final status was first read. Null while
  // the batch is open.
  finalizedAt: string | null;
  // When a run first read the batch, at or after its deadline, and found it
  // still open, or its run's next pass first sent its requests at the normal
  // price, whatever the batch's status. The batch is late from then on, and its
  // results are never used. Null while neither has happened.
  deadlineMissedAt: string | null;
  // When a pass of the run first read the batch and got its results. Null
  // until then.
  resultsReadAt: string | null;
  // When the settle job last tried to read the batch.
  settleReadAt: string | null;
  // The event id (or, for an event without one, the
  // `X-OpenRouter-Idempotency-Key`) of the completion webhook delivery the
  // batch last handled, and when it arrived. A delivery carrying the same key
  // again is a repeat. Null until a delivery has been handled.
  callbackKey: string | null;
  callbackReceivedAt: string | null;
  // When the settle job billed the batch, and what it billed, in USD: the
  // cost OpenRouter reported, or the estimate when it reported none. Null
  // until the batch is settled.
  settledAt: string | null;
  billedUsd: number | null;
  billedAtEstimate: boolean | null;
  // When an operator chose not to bill a settled batch whose charge drew
  // nothing, and why. Null unless written off.
  writtenOffAt: string | null;
  writeOffReason: string | null;
}

// What a batch costs as the run that submitted it reads it: pending until the
// settle job bills it, then what it was billed, in USD, and whether that was
// the estimate because OpenRouter reported no cost.
export type AIBatchCost =
  | { kind: 'pending' }
  | { kind: 'settled'; usd: number; estimated: boolean };

export function aiBatchCost(batch: AIBatch): AIBatchCost {
  if (batch.settledAt === null || batch.billedUsd === null) {
    return { kind: 'pending' };
  }
  return {
    kind: 'settled',
    usd: batch.billedUsd,
    estimated: batch.billedAtEstimate === true,
  };
}

// Whether the batch is late: a run read it at or after its deadline and
// found it still open, so that run sends the same requests at the normal
// price (ADR 030 §1.3). A late batch is billed like any other, and its
// results are discarded, so the requests aren't answered twice.
export function isLateAIBatch(batch: AIBatch): boolean {
  return batch.deadlineMissedAt !== null;
}

export interface NewAIBatch {
  batchId: string;
  runId: string;
  actsAs: string;
  realm: RealmIdentifier;
  automationId: RealmResourceIdentifier;
  model: string;
  requestCount: number;
  // The run milestone the run was in when its pass sent the batch.
  milestone?: string;
  // The batch's requests as the batch path sent them, kept for the run's
  // next pass (`AIBatchRequest`).
  requests?: AIBatchRequest[];
  estimatedUsd: number;
  runAIReservation: string;
  reservedCredits: number;
  // What the batch holds against its payer's balance (`aiBatchHoldEstimate`),
  // no more than `reservedCredits`. Its whole reservation when absent.
  heldCredits?: number;
  deadline: Date;
  expiresAt: Date | null;
  state: string;
  // When OpenRouter accepted the batch. Defaults to when the row is written,
  // which is when a submit records the batch it was answered with.
  submittedAt?: Date;
}

// How a worker task settles batches: the realm-server side reads each
// unsettled batch from OpenRouter and bills the ones that have ended (see
// `ai-batch-settle.ts` in realm-server), since only it holds the platform's
// OpenRouter key and the billing functions.
export interface AIBatchSettlement {
  // `onProgress` is called as the pass makes progress, after each batch.
  settle(opts?: { onProgress?: () => void }): Promise<AIBatchSettlementResult>;
  // Reads from OpenRouter the status of each open batch a run waits on and
  // records it, so the minute tick starts the run's next pass once its batch
  // has ended even when OpenRouter's completion webhook never arrived (ADR
  // 030 §1.2). `onProgress` is called after each batch.
  checkWaiting?(opts?: {
    now?: Date;
    onProgress?: () => void;
  }): Promise<AIBatchWaitingCheckResult>;
}

// What a check of waiting runs' batches found: batches it read in a final
// status (`ended`), batches still open (`open`), and batches it couldn't
// read (`failed`).
export interface AIBatchWaitingCheckResult {
  ended: number;
  open: number;
  failed: number;
}

// What a settle pass did: batches it billed (`settled`), batches still
// running (`open`), and batches it couldn't read or bill this pass
// (`failed`).
export interface AIBatchSettlementResult {
  settled: number;
  open: number;
  failed: number;
}

// The credits held by unsettled batches: those billed to `actsAs` (the
// balance check), or those of `automationId` that runs other than Previews
// and Run nows submitted (the credit caps), other than `excludeRunId`'s
// when one is named. A batch is billed only once it ends, so from submit
// until the settle job bills it, a batch holds a pessimistic estimate of its
// bill (`held_credits`, `aiBatchHoldEstimate`), not what it reserved on its
// run's AI spending cap: its requests' worst case at the batch price, plus
// their worst case at the normal price for the requests the run's next pass
// sends when it misses its deadline (ADR 067 §1.1). A batch recorded without
// `held_credits` holds what it reserved. A run's batches together hold
// no more than the estimate of its AI its admission held
// (`ai_hold_credits`), while what the run has spent and reserved is within
// that estimate (ADR 067 §1.2).
//
// A row recorded without either holds the reservation its run's
// row still names (`ai_reservations`). A row whose reservation is gone too
// holds twice its estimate. The estimate is the most the batch can be
// billed, so twice it covers the batch's own bill with headroom.
//
// The admission of a run's next pass names that run in `excludeRunId` for
// the credit caps: its batches are part of the run that check already let
// start (ADR 067 §1.3). For the balance it names the run when the pass will
// hold an estimate of the run's AI, which covers its batches; a pass with no
// estimate counts them, since its hold doesn't.
//
// A batch stops holding `AI_BATCH_HOLD_SECONDS` after it was submitted. By
// then OpenRouter has deleted its results (a `410`, 30 days after submit),
// which the settle job bills at its estimate, so a batch still unsettled is
// one OpenRouter doesn't know (`404`) or won't answer for. The settle job
// keeps reading it and the unsettled batch alert reports it, but it no
// longer keeps the payer short or takes from the automation's caps.
//
// While the submitting run's own credit hold counts
// (`creditsHeldByRunsInFlight`), that hold already covers the batch: it
// counts what the run has reserved on its AI spending cap, the batch's
// reservation included. So a batch holds only once its run's hold has
// stopped counting, or its run's row is gone.
// 30 days until OpenRouter deletes a batch's results, and a day of slack for
// the settle pass that bills the `410`.
export const AI_BATCH_HOLD_SECONDS = 31 * 24 * 60 * 60;

export async function creditsHeldByUnsettledAIBatches(
  querier: Querier,
  filter: (
    | { actsAs: string; automationId?: undefined }
    | { automationId: RealmResourceIdentifier; actsAs?: undefined }
  ) & { excludeRunId?: string },
): Promise<number> {
  return (await creditHoldOfUnsettledAIBatches(querier, filter)).credits;
}

// What `creditsHeldByUnsettledAIBatches` counts, with how many runs
// submitted the batches that hold and the most any one of those runs' batches
// hold, so a refusal can say what holds.
export interface BatchCreditHold extends CreditHold {
  largestRun: number;
}

export async function creditHoldOfUnsettledAIBatches(
  querier: Querier,
  filter: (
    | { actsAs: string; automationId?: undefined }
    | { automationId: RealmResourceIdentifier; actsAs?: undefined }
  ) & { excludeRunId?: string },
): Promise<BatchCreditHold> {
  let [row] = await querier([
    'SELECT COALESCE(SUM(held), 0) AS held, COUNT(run_id) AS runs, COALESCE(MAX(held), 0) AS largest FROM (',
    // A run's batches hold no more than its AI estimate while what it has
    // spent and reserved is within it. LEAST ignores a null, so a run with
    // no estimate, or one past it (whose reservations past it were checked
    // against the balance), holds its batches' whole reservations.
    'SELECT b.run_id, LEAST(SUM(COALESCE(b.held_credits, b.reserved_credits, CAST(r.ai_reservations ->> b.run_ai_reservation AS numeric), b.estimated_usd *',
    param(2 * CREDITS_PER_USD),
    ')), MAX(CASE WHEN r.ai_hold_credits > 0 AND',
    ...runAICommitted('r'),
    '<= r.ai_hold_credits THEN r.ai_hold_credits END)) AS held FROM ai_batches b LEFT JOIN automation_runs r ON r.id = b.run_id',
    'WHERE b.settled_at IS NULL',
    'AND b.submitted_at > now() - make_interval(secs =>',
    param(AI_BATCH_HOLD_SECONDS),
    ') AND',
    ...((filter.actsAs !== undefined
      ? ['b.acts_as =', param(filter.actsAs)]
      : [
          'b.automation_id =',
          param(filter.automationId),
          'AND r.trigger IS DISTINCT FROM',
          param(MANUAL_RUN_TRIGGER),
        ]) as Expression),
    ...((filter.excludeRunId !== undefined
      ? ['AND b.run_id IS DISTINCT FROM', param(filter.excludeRunId)]
      : []) as Expression),
    'AND NOT',
    ...runCreditHoldCounts('r'),
    'GROUP BY b.run_id) per_run',
  ] as Expression);
  return {
    credits: Number(row?.held ?? 0),
    runs: Number(row?.runs ?? 0),
    largestRun: Number(row?.largest ?? 0),
  };
}

// How many of an automation's latest billed batches a batch's hold is
// estimated from, and how far above the most any of them billed per request.
export const AI_BATCH_HOLD_HISTORY = 20;
export const AI_BATCH_HOLD_FACTOR = 2;

// A pessimistic estimate of what a batch of `requestCount` requests will be
// billed, held against its payer's balance in place of `reserved`, its worst
// case (ADR 067 §1.2): `AI_BATCH_HOLD_FACTOR` times the most any of the
// automation's last `AI_BATCH_HOLD_HISTORY` billed batches to `model` cost
// per request, whoever's run sent them, times `requestCount`, and no more than
// `reserved`. A batch billed at its estimate because it expired without a
// reported cost isn't read. `reserved` when no batch of the automation to
// that model has been billed yet, so a switch to a dearer model doesn't
// estimate from the cheaper one's bills.
//
// A request's worst case counts its whole output limit, which for a request
// that may write 128,000 tokens is about a hundred times what it is billed.
export async function aiBatchHoldEstimate(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  model: string,
  requestCount: number,
  reserved: number,
): Promise<number> {
  let [row] = await querier([
    'SELECT MAX(per_request) AS largest, COUNT(*) AS billed FROM (SELECT billed_usd / request_count AS per_request FROM ai_batches WHERE automation_id =',
    param(automationId),
    'AND model =',
    param(model),
    'AND settled_at IS NOT NULL AND billed_usd IS NOT NULL AND billed_at_estimate IS NOT TRUE',
    'ORDER BY settled_at DESC LIMIT',
    param(AI_BATCH_HOLD_HISTORY),
    ') recent',
  ] as Expression);
  if (!(Number(row?.billed ?? 0) > 0)) {
    return reserved;
  }
  let largest = Number(row?.largest ?? 0);
  return Math.min(
    Math.ceil(largest * AI_BATCH_HOLD_FACTOR * requestCount * CREDITS_PER_USD),
    reserved,
  );
}

export function isFinalAIBatchState(state: string): boolean {
  return AI_BATCH_FINAL_STATES.includes(state);
}

// One request of a batch: the id OpenRouter answers it under, and the chat
// completion body sent for it.
export interface AIBatchRequest {
  customId: string;
  body: Record<string, unknown>;
}

// Records a submitted batch, or returns the record already there for its id,
// so recording the same submit twice gives one row. The batch's requests are
// recorded with it, for the run's next pass.
export async function recordAIBatch(
  dbAdapter: DBAdapter,
  batch: NewAIBatch,
): Promise<AIBatch> {
  if (!Number.isInteger(batch.requestCount) || batch.requestCount < 1) {
    throw new Error(
      `a batch holds a whole number of requests, 1 or more, not ${batch.requestCount}`,
    );
  }
  if (!Number.isFinite(batch.estimatedUsd) || batch.estimatedUsd < 0) {
    throw new Error(
      `a batch's estimate is a finite number of USD, 0 or more, not ${batch.estimatedUsd}`,
    );
  }
  if (!Number.isFinite(batch.reservedCredits) || batch.reservedCredits < 0) {
    throw new Error(
      `a batch reserves a finite number of credits, 0 or more, not ${batch.reservedCredits}`,
    );
  }
  let [created] = await query(dbAdapter, [
    'WITH created AS (INSERT INTO ai_batches (batch_id, run_id, acts_as, realm, automation_id, model, request_count, milestone, estimated_usd, run_ai_reservation, reserved_credits, held_credits, deadline, expires_at, state, submitted_at) VALUES (',
    param(batch.batchId),
    ',',
    param(batch.runId),
    ',',
    param(batch.actsAs),
    ',',
    param(batch.realm),
    ',',
    param(batch.automationId),
    ',',
    param(batch.model),
    ',',
    param(batch.requestCount),
    ',',
    param(batch.milestone ?? null),
    ',',
    param(batch.estimatedUsd),
    ',',
    param(batch.runAIReservation),
    ',',
    param(batch.reservedCredits),
    ',',
    param(batch.heldCredits ?? null),
    ',',
    param(batch.deadline.toISOString()),
    ',',
    param(batch.expiresAt ? batch.expiresAt.toISOString() : null),
    ',',
    param(batch.state),
    ', COALESCE(CAST(',
    param(batch.submittedAt ? batch.submittedAt.toISOString() : null),
    'AS timestamptz), now())',
    ') ON CONFLICT (batch_id) DO NOTHING RETURNING *)',
    ...((batch.requests
      ? [
          ', kept AS (INSERT INTO ai_batch_requests (batch_id, requests) SELECT batch_id,',
          param(JSON.stringify(batch.requests)),
          '::jsonb FROM created)',
        ]
      : []) as Expression),
    'SELECT * FROM created',
  ]);
  if (created) {
    return batchFromRow(created);
  }
  let existing = await getAIBatch(dbAdapter, batch.batchId);
  if (!existing) {
    throw new Error(`batch ${batch.batchId} was neither recorded nor found`);
  }
  return existing;
}

export async function getAIBatch(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<AIBatch | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT * FROM ai_batches WHERE batch_id =',
    param(batchId),
  ]);
  return row ? batchFromRow(row) : undefined;
}

// Records the status OpenRouter last reported for a batch, and its expiry
// when it reports one. A batch already in a final status keeps it: OpenRouter
// does no more work on it, so a read that arrives out of order can't reopen
// it. The first read of a final status also records when the batch reached
// it: `finalizedAt`, OpenRouter's time, when given, otherwise the time of the
// read. Returns the batch as recorded, or undefined when there is no such
// batch.
export async function recordAIBatchState(
  dbAdapter: DBAdapter,
  batchId: string,
  {
    state,
    expiresAt,
    finalizedAt,
  }: { state: string; expiresAt?: Date | null; finalizedAt?: Date | null },
): Promise<AIBatch | undefined> {
  let finalized: Expression = isFinalAIBatchState(state)
    ? [
        ', finalized_at = COALESCE(finalized_at, CAST(',
        param(finalizedAt ? finalizedAt.toISOString() : null),
        'AS timestamptz), now())',
      ]
    : [];
  let [row] = await query(dbAdapter, [
    'UPDATE ai_batches SET state = CASE WHEN state IN (',
    ...finalStatesList(),
    ') THEN state ELSE',
    param(state),
    'END, expires_at = COALESCE(',
    param(expiresAt ? expiresAt.toISOString() : null),
    ', expires_at)',
    ...finalized,
    ', state_read_at = now() WHERE batch_id =',
    param(batchId),
    'RETURNING *',
  ]);
  return row ? batchFromRow(row) : undefined;
}

// The batches the settle job hasn't billed yet, the ones it hasn't tried to
// read for longest first, so batches OpenRouter can't answer for take their
// turn behind the rest instead of ahead of them.
export async function listUnsettledAIBatches(
  dbAdapter: DBAdapter,
  { limit }: { limit: number },
): Promise<AIBatch[]> {
  let rows = await query(dbAdapter, [
    'SELECT * FROM ai_batches WHERE settled_at IS NULL ORDER BY settle_read_at NULLS FIRST, submitted_at LIMIT',
    param(limit),
  ]);
  return rows.map(batchFromRow);
}

// Records that the settle job is trying to read a batch, whatever comes of
// it.
export async function recordAIBatchSettleRead(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE ai_batches SET settle_read_at = now() WHERE batch_id =',
    param(batchId),
  ]);
}

// Records that a run read a batch at or after its deadline and found it
// still open, the first time that happens. Returns the batch as recorded, or
// undefined when there is no such batch.
export async function recordAIBatchReadByRun(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<AIBatch | undefined> {
  let [row] = await query(dbAdapter, [
    'UPDATE ai_batches SET deadline_missed_at = COALESCE(deadline_missed_at, CASE WHEN deadline <= now() AND state NOT IN (',
    ...finalStatesList(),
    ') THEN now() END) WHERE batch_id =',
    param(batchId),
    'RETURNING *',
  ]);
  return row ? batchFromRow(row) : undefined;
}

// The requests recorded with a batch, in the order the script listed them,
// or undefined when none are held for it.
export async function getAIBatchRequests(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<AIBatchRequest[] | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT requests FROM ai_batch_requests WHERE batch_id =',
    param(batchId),
  ]);
  if (!row) {
    return undefined;
  }
  let requests =
    typeof row.requests === 'string' ? JSON.parse(row.requests) : row.requests;
  return Array.isArray(requests) ? (requests as AIBatchRequest[]) : undefined;
}

// The open batches runs wait on: each waiting run's latest batch, while its
// last recorded status isn't final and its deadline hasn't passed by `now`,
// the ones the tick tried to read longest ago first, so a batch whose read
// fails takes its turn behind the rest. A batch past its deadline needs no
// read, since its run's next pass starts at the deadline whatever its
// status.
export async function listWaitingOpenAIBatches(
  dbAdapter: DBAdapter,
  { now, limit }: { now: Date; limit: number },
): Promise<AIBatch[]> {
  let rows = await query(dbAdapter, [
    'SELECT b.* FROM automation_runs r',
    'JOIN LATERAL (SELECT * FROM ai_batches WHERE run_id = r.id ORDER BY submitted_at DESC LIMIT 1) b ON true',
    "WHERE r.state = 'waiting' AND b.state NOT IN (",
    ...finalStatesList(),
    ') AND b.deadline >',
    param(now.toISOString()),
    '::timestamptz ORDER BY b.waiting_checked_at NULLS FIRST, b.submitted_at LIMIT',
    param(limit),
  ]);
  return rows.map((row) => batchFromRow(row));
}

// Records that the minute tick is trying to read the batch's status for its
// waiting run, whatever comes of the read.
export async function recordAIBatchWaitingCheck(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE ai_batches SET waiting_checked_at = now() WHERE batch_id =',
    param(batchId),
  ]);
}

// Records that the completion webhook delivery keyed `key` was handled for
// the batch. Returns false when there is no such batch.
export async function recordAIBatchCallback(
  dbAdapter: DBAdapter,
  batchId: string,
  key: string,
): Promise<boolean> {
  let [row] = await query(dbAdapter, [
    'UPDATE ai_batches SET callback_key =',
    param(key),
    ', callback_received_at = now() WHERE batch_id =',
    param(batchId),
    'RETURNING batch_id',
  ]);
  return Boolean(row);
}

// Drops the requests held for each batch whose run has ended: no pass will
// read them again.
export async function dropFinishedAIBatchRequests(
  dbAdapter: DBAdapter,
): Promise<void> {
  await query(dbAdapter, [
    'DELETE FROM ai_batch_requests q USING ai_batches b, automation_runs r WHERE q.batch_id = b.batch_id AND r.id = b.run_id',
    "AND r.state IN ('complete', 'error', 'canceled')",
  ]);
}

// How long a run waits before its next pass tries again to read a batch that
// completed and couldn't be read, by how many times that has happened: 1, 5
// and 15 minutes, then an hour each time after.
export const AI_BATCH_UNREADABLE_BACKOFF_SECONDS = [60, 300, 900, 3600];

// Records that a run's pass couldn't read the results of its batch, which
// completed, or couldn't reach the realm server for the run's journal at
// all, and when the tick may start the run's next pass again (`retry_at`),
// each time later than the last.
export async function recordAIBatchUnreadable(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<void> {
  let steps = AI_BATCH_UNREADABLE_BACKOFF_SECONDS;
  await query(dbAdapter, [
    'UPDATE ai_batches SET unreadable_count = unreadable_count + 1,',
    'retry_at = now() + make_interval(secs => (ARRAY[',
    ...steps.flatMap((seconds, index) =>
      index === 0 ? [param(seconds)] : [',', param(seconds)],
    ),
    ']::integer[])[LEAST(unreadable_count + 1,',
    param(steps.length),
    ')]) WHERE batch_id =',
    param(batchId),
  ] as Expression);
}

// Records that a run's pass sends the batch's requests at the normal price,
// whatever the batch's status: the batch is late from then on, so no later
// attempt of the pass switches to its results after its requests were paid
// for again.
export async function recordAIBatchFallback(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE ai_batches SET deadline_missed_at = COALESCE(deadline_missed_at, now()) WHERE batch_id =',
    param(batchId),
  ]);
}

// Gives back to the run's `resolveCalls` count the `count` requests of a
// batch that fell back to the normal price. The submit counted each request,
// and the pass counts each again as it sends it at the normal price, so a
// script reaches the cap at the same point with batching on or off (ADR 030
// §1.1).
export async function giveBackAIBatchRequestCalls(
  dbAdapter: DBAdapter,
  runId: string,
  count: number,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE automation_runs SET resolve_calls = GREATEST(resolve_calls -',
    param(count),
    ', 0) WHERE id =',
    param(runId),
  ]);
}

// The batches a run submitted, oldest first.
export async function listAIBatchesForRun(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<AIBatch[]> {
  let rows = await query(dbAdapter, [
    'SELECT * FROM ai_batches WHERE run_id =',
    param(runId),
    'ORDER BY submitted_at',
  ]);
  return rows.map(batchFromRow);
}

// Records that the settle job billed a batch `usd`, at its estimate when
// `estimated`. The first settlement stands: a batch already settled keeps
// what it was billed, and this returns undefined.
export async function recordAIBatchSettled(
  dbAdapter: DBAdapter,
  batchId: string,
  { usd, estimated }: { usd: number; estimated: boolean },
): Promise<AIBatch | undefined> {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(
      `a batch is billed a finite number of USD, 0 or more, not ${usd}`,
    );
  }
  let [row] = await query(dbAdapter, [
    'UPDATE ai_batches SET settled_at = now(), billed_usd =',
    param(usd),
    ', billed_at_estimate =',
    param(estimated),
    'WHERE batch_id =',
    param(batchId),
    'AND settled_at IS NULL RETURNING *',
  ]);
  return row ? batchFromRow(row) : undefined;
}

// Records that an operator chose not to bill a settled batch whose charge
// drew nothing, with the reason they gave. The ledger is checked in the same
// statement, so a batch charged meanwhile isn't written off. Returns the
// batch as recorded, or undefined when there is no such settled batch, it is
// already written off, or it has a charge.
export async function writeOffAIBatch(
  dbAdapter: DBAdapter,
  batchId: string,
  reason: string,
): Promise<AIBatch | undefined> {
  if (reason.trim() === '') {
    throw new Error('writing off a batch takes a reason');
  }
  let [row] = await query(dbAdapter, [
    'UPDATE ai_batches SET written_off_at = now(), write_off_reason =',
    param(reason.trim()),
    'WHERE batch_id =',
    param(batchId),
    'AND settled_at IS NOT NULL AND written_off_at IS NULL',
    "AND NOT EXISTS (SELECT 1 FROM credits_ledger l WHERE l.charge_kind = 'batched_ai' AND l.batch_id = ai_batches.batch_id)",
    'RETURNING *',
  ]);
  return row ? batchFromRow(row) : undefined;
}

// A batch submit in flight to OpenRouter: an `ai_batch_submits` row. The
// submit handler writes it before it sends the submit, and drops it once the
// outcome is known. One the handler never got back to is a submit cut off by
// a process stop, which may have left a batch the platform pays for with no
// `ai_batches` row; the settle job reports it (`claimStoppedAIBatchSubmits`).
export interface AIBatchSubmit {
  // The reservation the batch takes on its run's AI spending cap, which the
  // batch's `ai_batches` row names once it is written.
  runAIReservation: string;
  runId: string;
  actsAs: string;
  realm: RealmIdentifier;
  automationId: RealmResourceIdentifier;
  model: string;
  requestCount: number;
  estimatedUsd: number;
  // ISO time the submit was sent.
  sentAt: string;
  // ISO time the handler stops waiting for OpenRouter's answer: its outbound
  // total timeout from `sentAt`.
  answerBy: string;
}

export async function recordAIBatchSubmit(
  dbAdapter: DBAdapter,
  submit: Omit<AIBatchSubmit, 'sentAt' | 'answerBy'> & { answerBy: Date },
): Promise<void> {
  await query(dbAdapter, [
    'INSERT INTO ai_batch_submits (run_ai_reservation, run_id, acts_as, realm, automation_id, model, request_count, estimated_usd, answer_by) VALUES (',
    param(submit.runAIReservation),
    ',',
    param(submit.runId),
    ',',
    param(submit.actsAs),
    ',',
    param(submit.realm),
    ',',
    param(submit.automationId),
    ',',
    param(submit.model),
    ',',
    param(submit.requestCount),
    ',',
    param(submit.estimatedUsd),
    ',',
    param(submit.answerBy.toISOString()),
    '::timestamptz)',
  ]);
}

// Drops the record of a submit whose outcome is known: OpenRouter refused
// it, it never left, or its batch's `ai_batches` row is written.
export async function dropAIBatchSubmit(
  dbAdapter: DBAdapter,
  runAIReservation: string,
): Promise<void> {
  await query(dbAdapter, [
    'DELETE FROM ai_batch_submits WHERE run_ai_reservation =',
    param(runAIReservation),
  ]);
}

// Records that a submit whose outcome is unknown was reported to Sentry, so
// the settle job doesn't report it again.
export async function recordAIBatchSubmitReported(
  dbAdapter: DBAdapter,
  runAIReservation: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE ai_batch_submits SET reported_at = COALESCE(reported_at, now()) WHERE run_ai_reservation =',
    param(runAIReservation),
  ]);
}

// Claims, for reporting, each submit whose handler stopped waiting before
// `answeredBefore`, that nothing has reported, and whose batch has no
// `ai_batches` row: a submit its handler never got back to. Each is stamped reported as it is claimed, so it is
// returned once, even to passes that run at the same time. It first drops
// the records it no longer needs: each one whose `ai_batches` row exists,
// and each reported one sent before `forgetBefore`.
export async function claimStoppedAIBatchSubmits(
  dbAdapter: DBAdapter,
  {
    answeredBefore,
    forgetBefore,
    limit,
  }: { answeredBefore: Date; forgetBefore: Date; limit: number },
): Promise<AIBatchSubmit[]> {
  await query(dbAdapter, [
    'DELETE FROM ai_batch_submits s WHERE EXISTS (SELECT 1 FROM ai_batches b WHERE b.run_ai_reservation = s.run_ai_reservation)',
    'OR (s.reported_at IS NOT NULL AND s.sent_at <',
    param(forgetBefore.toISOString()),
    '::timestamptz)',
  ]);
  let rows = await query(dbAdapter, [
    'UPDATE ai_batch_submits SET reported_at = now() WHERE run_ai_reservation IN (',
    'SELECT s.run_ai_reservation FROM ai_batch_submits s WHERE s.reported_at IS NULL AND s.answer_by <',
    param(answeredBefore.toISOString()),
    '::timestamptz AND NOT EXISTS (SELECT 1 FROM ai_batches b WHERE b.run_ai_reservation = s.run_ai_reservation)',
    'ORDER BY s.answer_by LIMIT',
    param(limit),
    'FOR UPDATE SKIP LOCKED) AND reported_at IS NULL RETURNING *',
  ]);
  return rows.map((row) => ({
    runAIReservation: String(row.run_ai_reservation),
    runId: String(row.run_id),
    actsAs: String(row.acts_as),
    realm: row.realm as RealmIdentifier,
    automationId: row.automation_id as RealmResourceIdentifier,
    model: String(row.model),
    requestCount: Number(row.request_count),
    estimatedUsd: Number(row.estimated_usd),
    sentAt: iso(row.sent_at)!,
    answerBy: iso(row.answer_by)!,
  }));
}

function finalStatesList() {
  return AI_BATCH_FINAL_STATES.flatMap((state, index) =>
    index === 0 ? [param(state)] : [',', param(state)],
  );
}

function batchFromRow(row: Record<string, PgPrimitive>): AIBatch {
  return {
    batchId: String(row.batch_id),
    runId: String(row.run_id),
    actsAs: String(row.acts_as),
    realm: row.realm as RealmIdentifier,
    automationId: row.automation_id as RealmResourceIdentifier,
    model: String(row.model),
    requestCount: Number(row.request_count),
    milestone: row.milestone == null ? null : String(row.milestone),
    estimatedUsd: Number(row.estimated_usd),
    runAIReservation: String(row.run_ai_reservation),
    reservedCredits:
      row.reserved_credits == null ? null : Number(row.reserved_credits),
    deadline: iso(row.deadline)!,
    expiresAt: iso(row.expires_at),
    state: String(row.state),
    stateReadAt: iso(row.state_read_at)!,
    submittedAt: iso(row.submitted_at)!,
    finalizedAt: iso(row.finalized_at),
    deadlineMissedAt: iso(row.deadline_missed_at),
    resultsReadAt: iso(row.results_read_at),
    settleReadAt: iso(row.settle_read_at),
    callbackKey: row.callback_key == null ? null : String(row.callback_key),
    callbackReceivedAt: iso(row.callback_received_at),
    settledAt: iso(row.settled_at),
    billedUsd: row.billed_usd == null ? null : Number(row.billed_usd),
    billedAtEstimate:
      row.billed_at_estimate == null ? null : Boolean(row.billed_at_estimate),
    writtenOffAt: iso(row.written_off_at),
    writeOffReason:
      row.write_off_reason == null ? null : String(row.write_off_reason),
  };
}

function iso(value: PgPrimitive | undefined): string | null {
  if (value == null) {
    return null;
  }
  return new Date(value as string).toISOString();
}

// One of an automation's open batches, as the automation's status reports
// it: a batch whose run hasn't ended and hasn't read the batch's answers yet,
// so pausing or removing the automation changes when, or whether, the run
// goes on.
export interface OpenAIBatch {
  batchId: string;
  // ISO time: when the batch is due back, and the run goes on at the latest.
  deadline: string;
  requestCount: number;
  // The run waits on something besides the batch: the automation is paused
  // or waiting for a key approval, or the run's last pass couldn't read the
  // batch, which completed, and waits for its retry. Never while a pass of
  // the run is going.
  held: boolean;
  // The run that waits on the batch.
  runId: string;
  // ISO time: when OpenRouter accepted the batch.
  submittedAt: string;
  // OpenRouter's status for the batch as last read.
  state: string;
  // What Boxel charged for the batch: pending until the settle job bills
  // the batch, which can come before or after the run goes on.
  cost: AIBatchCharge;
}

// How many open batches the status lists, earliest deadline first.
// `openBatchCount` counts them all.
export const OPEN_AI_BATCHES_LISTED = 20;

// The open batches' tables: a batch `b` of the switched-on automation `a`,
// and the run `r` that sent it.
const OPEN_BATCHES_FROM: Expression = [
  'FROM ai_batches b JOIN automations a ON a.automation_id = b.automation_id',
  'JOIN automation_runs r ON r.id = b.run_id',
];
// Whether batch `b` is open: its run hasn't ended, and no pass of it has
// read the batch's answers or sent its requests at the normal price.
const OPEN_BATCH: Expression = [
  "AND r.state IN ('pending', 'running', 'waiting')",
  'AND b.results_read_at IS NULL AND b.deadline_missed_at IS NULL',
];

// Whether the run of open batch `b` waits on more than the batch, as
// `OpenAIBatch.held` says it.
const HELD_BATCH =
  "(r.state <> 'running' AND (a.state IN ('paused', 'waiting-for-key-approval') OR (b.retry_at IS NOT NULL AND b.retry_at > now()))) AS held";

// For each of `automationIds` with open batches, how many the automation has
// and the earliest deadline among them (an ISO time), as `readOpenAIBatches`
// counts them, in one query for a whole list of automations.
export async function readOpenAIBatchCounts(
  querier: Querier,
  automationIds: string[],
): Promise<Map<string, { count: number; nextDeadline: string }>> {
  let counts = new Map<string, { count: number; nextDeadline: string }>();
  if (automationIds.length === 0) {
    return counts;
  }
  let rows = (await querier([
    'SELECT b.automation_id, COUNT(*)::int AS count, MIN(b.deadline) AS next_deadline',
    ...OPEN_BATCHES_FROM,
    'WHERE b.automation_id IN (',
    ...separatedByCommas(automationIds.map((id) => [param(id)])),
    ')',
    ...OPEN_BATCH,
    'GROUP BY b.automation_id',
  ] as Expression)) as Record<string, PgPrimitive>[];
  for (let row of rows) {
    counts.set(String(row.automation_id), {
      count: Number(row.count),
      nextDeadline: iso(row.next_deadline)!,
    });
  }
  return counts;
}

// The automation's open batches: each batch whose run hasn't ended and hasn't
// read its answers, which is every batch a pause holds and a remove cancels
// the run of. The platform still bills each one, whatever becomes of its
// run.
export async function readOpenAIBatches(
  dbAdapter: DBAdapter,
  automationId: RealmResourceIdentifier,
): Promise<{ batches: OpenAIBatch[]; count: number }> {
  let open: Expression = [
    ...OPEN_BATCHES_FROM,
    'WHERE b.automation_id =',
    param(automationId),
    ...OPEN_BATCH,
  ];
  let rows = await query(dbAdapter, [
    'SELECT b.batch_id, b.deadline, b.request_count, b.run_id, b.submitted_at, b.state, b.settled_at, b.billed_at_estimate,',
    HELD_BATCH,
    ',',
    BATCH_CHARGED_CREDITS,
    ...open,
    'ORDER BY b.deadline, b.batch_id LIMIT',
    param(OPEN_AI_BATCHES_LISTED),
  ]);
  let batches = rows.map((row) => ({
    batchId: String(row.batch_id),
    deadline: new Date(row.deadline as string).toISOString(),
    requestCount: Number(row.request_count),
    held: Boolean(row.held),
    runId: String(row.run_id),
    submittedAt: iso(row.submitted_at)!,
    state: String(row.state),
    cost: chargeOf(row),
  }));
  if (batches.length < OPEN_AI_BATCHES_LISTED) {
    return { batches, count: batches.length };
  }
  let [{ count }] = (await query(dbAdapter, [
    'SELECT COUNT(*)::int AS count',
    ...open,
  ])) as { count: number }[];
  return { batches, count: Number(count) };
}

// What Boxel charged for a batch, in credits, as the console shows the
// batch: pending until the settle job bills the batch, then the credits of
// the batch's `batched_ai` charge, and whether the settle job billed the
// estimate because OpenRouter reported no cost. The console shows a person
// only what Boxel charged, never the provider's own price (ADR 049 §1.4).
export type AIBatchCharge =
  | { kind: 'pending' }
  | { kind: 'settled'; credits: number; estimated: boolean };

// The credits a batch's `batched_ai` charge took, as `charged_credits`,
// for a query whose batch is `b`.
const BATCH_CHARGED_CREDITS =
  "(SELECT -SUM(l.credit_amount) FROM credits_ledger l WHERE l.charge_kind = 'batched_ai' AND l.run_id = b.run_id AND l.batch_id = b.batch_id) AS charged_credits";

function chargeOf(row: Record<string, PgPrimitive>): AIBatchCharge {
  if (row.settled_at == null) {
    return { kind: 'pending' };
  }
  return {
    kind: 'settled',
    credits: row.charged_credits == null ? 0 : Number(row.charged_credits),
    estimated: row.billed_at_estimate === true,
  };
}

// How a batch ended for the run that waits on its answers:
// - `waiting`: no pass of the run has read the batch yet, and the run
//   hasn't ended;
// - `completed`: a pass read the batch and got its results
//   (`results_read_at`);
// - `deadline-reached`: a run found the batch still open at the deadline, or
//   a pass sent the batch's requests at the normal price, so the batch's
//   results are never used (`deadlineMissedAt`);
// - `provider-ended`: the same fallback, for a batch OpenRouter had already
//   ended as failed, expired or cancelled when a run first found the batch
//   unusable;
// - `run-ended`: the run ended before any pass read the batch, as a run
//   canceled while it waits does.
export type RunAIBatchOutcome =
  | 'waiting'
  | 'completed'
  | 'deadline-reached'
  | 'provider-ended'
  | 'run-ended';

// A batch as the console's run timeline shows it: a wait inside the run that
// sent it (ADR 030 §1.2).
export interface RunAIBatch {
  batchId: string;
  // The run that sent the batch, and waits on it.
  runId: string;
  // The run milestone the run was in when its pass sent the batch.
  milestone: string | null;
  requestCount: number;
  // ISO times: when OpenRouter accepted the batch, when the batch is due
  // back, and when OpenRouter stopped work on the batch, if it has.
  submittedAt: string;
  deadline: string;
  finalizedAt: string | null;
  // OpenRouter's status for the batch as last read, and when.
  state: string;
  stateReadAt: string;
  outcome: RunAIBatchOutcome;
  // Why the run waits on more than the batch, as the status route's open
  // batches count a hold: the automation is paused or waiting for a key
  // approval, or the run couldn't read the batch, which completed, and waits
  // for its retry (`retrying`). Null when nothing holds the run, or the
  // batch is no longer waited on.
  hold: AIBatchHold | null;
  cost: AIBatchCharge;
}

export type AIBatchHold = 'paused' | 'waiting-for-key-approval' | 'retrying';

// The batches a run sent, oldest first.
export async function readRunAIBatches(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<RunAIBatch[]> {
  let rows = await query(dbAdapter, [
    'SELECT b.*, r.state AS run_state, a.state AS automation_state,',
    '(b.retry_at IS NOT NULL AND b.retry_at > now()) AS retrying,',
    BATCH_CHARGED_CREDITS,
    'FROM ai_batches b JOIN automation_runs r ON r.id = b.run_id',
    'LEFT JOIN automations a ON a.automation_id = b.automation_id',
    'WHERE b.run_id =',
    param(runId),
    'ORDER BY b.submitted_at, b.batch_id',
  ]);
  return rows.map((row) => runBatchFromRow(row));
}

function runBatchFromRow(row: Record<string, PgPrimitive>): RunAIBatch {
  let batch = batchFromRow(row);
  let outcome = runBatchOutcome(batch, row);
  return {
    batchId: batch.batchId,
    runId: batch.runId,
    milestone: batch.milestone,
    requestCount: batch.requestCount,
    submittedAt: batch.submittedAt,
    deadline: batch.deadline,
    finalizedAt: batch.finalizedAt,
    state: batch.state,
    stateReadAt: batch.stateReadAt,
    outcome,
    hold: outcome === 'waiting' ? holdOf(row) : null,
    cost: chargeOf(row),
  };
}

function runBatchOutcome(
  batch: AIBatch,
  row: Record<string, PgPrimitive>,
): RunAIBatchOutcome {
  if (batch.deadlineMissedAt !== null) {
    // OpenRouter had ended the batch without results before any run found
    // the batch unusable.
    let endedFirst =
      batch.state !== 'completed' &&
      isFinalAIBatchState(batch.state) &&
      batch.finalizedAt !== null &&
      Date.parse(batch.finalizedAt) <= Date.parse(batch.deadlineMissedAt);
    return endedFirst ? 'provider-ended' : 'deadline-reached';
  }
  if (row.results_read_at != null) {
    return 'completed';
  }
  if (
    row.run_state === 'complete' ||
    row.run_state === 'error' ||
    row.run_state === 'canceled'
  ) {
    return 'run-ended';
  }
  return 'waiting';
}

// What holds the run of a batch it still waits on, as `readOpenAIBatches`
// counts `held`: nothing while a pass of the run is going.
function holdOf(row: Record<string, PgPrimitive>): AIBatchHold | null {
  if (row.run_state === 'running') {
    return null;
  }
  if (row.automation_state === 'paused') {
    return 'paused';
  }
  if (row.automation_state === 'waiting-for-key-approval') {
    return 'waiting-for-key-approval';
  }
  return row.retrying === true ? 'retrying' : null;
}

// Records that a pass of the batch's run read the batch and got its results,
// the first time that happens.
export async function recordAIBatchResultsRead(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE ai_batches SET results_read_at = COALESCE(results_read_at, now()) WHERE batch_id =',
    param(batchId),
  ]);
}

// Why the worker doesn't let a pass of a run whose card turns on `batchedAI`
// batch, decided before the pass starts, as the run's log line and its
// report name it:
// - `preview`: the run is a Preview, which never batches (ADR 030 §1.1).
// - `not-switched-on`: the automation isn't switched on, as for a Run now
//   before its switch-on. Batched AI is the payer's choice at switch-on,
//   recorded in the automation's caps snapshot, so only the runs of a
//   switched-on automation batch, a Run now among them.
// - `switched-on-without-batched-ai`: the automation's caps snapshot doesn't
//   turn batched AI on, as when its payer switched it on, or last resumed it,
//   before the card turned `batchedAI` on. Turning it on pauses the
//   automation, and the resume takes a snapshot that turns it on.
// - `automation-not-active`: the automation is paused, or waits for a key
//   approval, as for a Run now while it does. A run that waits on a batch
//   waits for the automation to be active again before its next pass
//   (ADR 030 §1.5), so a run started by hand meanwhile doesn't batch.
// - `no-batches-left`: the run has sent `MAX_RUN_BATCHES` batches.
// A pass that may batch can still send requests at the normal price: those
// waiting together that name different models, those past the journal's
// size, a batch the realm server refuses at submit (such as one whose
// reservation would pass `aiCredits`), and a late
// batch's requests. Each of those is named by a log line of its own, and
// gives no reason here.
export type UnbatchedAIReason =
  | 'preview'
  | 'not-switched-on'
  | 'switched-on-without-batched-ai'
  | 'automation-not-active'
  | 'no-batches-left';

export type RunBatching =
  | { batching: true }
  | {
      batching: false;
      unbatched?: { reason: UnbatchedAIReason; message: string };
    };

// Whether a pass of a run may send its AI requests as a batch: a run, not a
// Preview, whose card turns batched AI on, of an automation switched on with
// batched AI in its caps snapshot and active (not paused or waiting for a key
// approval), while the run has batches left (ADR 030 §1.1, §1.5, §1.7). A
// pass of a card that doesn't turn batched AI on has no reason to give:
// nothing asked it to batch.
export function runBatchingOf({
  cardBatchedAI,
  dryRun,
  automation,
  batchesSent,
  maxBatches,
}: {
  cardBatchedAI: boolean;
  dryRun: boolean;
  // The automation's row, when it is switched on.
  automation:
    | { state: string; capsSnapshot: { batchedAI?: boolean } }
    | undefined;
  batchesSent: number;
  maxBatches: number;
}): RunBatching {
  let unbatched = (reason: UnbatchedAIReason, message: string) => ({
    batching: false as const,
    unbatched: { reason, message },
  });
  if (!cardBatchedAI) {
    return { batching: false };
  }
  if (dryRun) {
    return unbatched(
      'preview',
      'The card turns batched AI on, and a Preview sends its AI requests at the normal price',
    );
  }
  if (!automation) {
    return unbatched(
      'not-switched-on',
      "The card turns batched AI on, and the automation isn't switched on, so this run sends its AI requests at the normal price: only the runs of an automation switched on with batched AI batch them, a Run now among them",
    );
  }
  if (automation.capsSnapshot.batchedAI !== true) {
    return unbatched(
      'switched-on-without-batched-ai',
      'The card turns batched AI on, and the automation was switched on, or last resumed, without it, so this run sends its AI requests at the normal price until the automation is resumed with batched AI on',
    );
  }
  if (
    automation.state === 'paused' ||
    automation.state === 'waiting-for-key-approval'
  ) {
    return unbatched(
      'automation-not-active',
      `The card turns batched AI on, and the automation is ${automation.state === 'paused' ? 'paused' : 'waiting for a key approval'}, so this run sends its AI requests at the normal price rather than wait for the automation to be active again`,
    );
  }
  if (batchesSent >= maxBatches) {
    return unbatched(
      'no-batches-left',
      `The run has sent ${batchesSent} batches, the most a run sends, so this pass sends its AI requests at the normal price`,
    );
  }
  return { batching: true };
}

// The run's log line saying why a pass doesn't batch: a platform `trigger`
// line whose `unbatchedReason` the run's report reads.
export function unbatchedAILogLine(unbatched: {
  reason: UnbatchedAIReason;
  message: string;
}) {
  return {
    kind: 'trigger' as const,
    level: 'info' as const,
    message: unbatched.message,
    data: { batching: false, unbatchedReason: unbatched.reason },
  };
}
