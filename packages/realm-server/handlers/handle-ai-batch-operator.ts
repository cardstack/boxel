import type Koa from 'koa';
import {
  getAIBatch,
  getAutomationRun,
  logger,
  param,
  query,
  recordAIBatch,
  writeOffAIBatch,
  SupportedMimeType,
  CREDITS_PER_USD,
  type DBAdapter,
  type RealmIdentifier,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import { chargeAIBatch } from '@cardstack/billing/ai-billing';
import {
  getUserByMatrixUserId,
  sumUpAvailableCredits,
} from '@cardstack/billing/billing-queries';
import {
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForNotFound,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import {
  callOpenRouterBatchAPI,
  MAX_AI_BATCH_DEADLINE_SECONDS,
  openRouterBatchURL,
  readOpenRouterBatch,
} from '../lib/openrouter-batches.ts';

const log = logger('ai-batch-settle');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The operator's levers for the batches the settle job reports and can't
// finish on its own (the `pricing` skill's runbook). Each is a Grafana
// endpoint: the Automations dashboard's batch panels call them through the
// realm-server operator datasource, and an operator can call them with the
// Grafana secret.

// Bills a settled batch whose charge drew nothing: its payer's balance held
// nothing when the settle job billed it. Charges what the settle job billed,
// to the person its run acted as, exactly as the settle job does, so a batch
// is still charged once however often this is called. A charge draws what the
// balance holds and the rest can never be billed, since the batch's one
// charge is then written, so a balance that can't cover the whole batch is
// refused unless `partial=true` says to draw what it holds. A written-off
// batch is refused: billing it is a decision to reverse the write-off, which
// this doesn't make.
export function handleBillAIBatch({
  dbAdapter,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let batchId = requiredParam(ctxt, 'batch');
    if (!batchId) {
      await sendResponseForBadRequest(ctxt, 'batch param must be specified');
      return;
    }
    let batch = await getAIBatch(dbAdapter, batchId);
    if (!batch) {
      await sendResponseForNotFound(ctxt, `There is no batch ${batchId}`);
      return;
    }
    if (batch.settledAt === null || batch.billedUsd === null) {
      await sendConflict(
        ctxt,
        `Batch ${batchId} isn't settled: the settle job bills it once it ends`,
      );
      return;
    }
    if (batch.writtenOffAt !== null) {
      await sendConflict(
        ctxt,
        `Batch ${batchId} was written off on ${batch.writtenOffAt}: ${batch.writeOffReason}`,
      );
      return;
    }
    let partial = ctxt.URL.searchParams.get('partial') === 'true';
    let payer = await getUserByMatrixUserId(dbAdapter, batch.actsAs);
    if (payer && !partial) {
      let credits = Math.round(batch.billedUsd * CREDITS_PER_USD);
      let balance = await sumUpAvailableCredits(dbAdapter, payer.id);
      if (balance < credits && !(await isAIBatchCharged(dbAdapter, batchId))) {
        await sendConflict(
          ctxt,
          `Nothing was charged for batch ${batchId}: ${batch.actsAs}'s balance holds ${Math.max(balance, 0)} of its ${credits} credits. Pass partial=true to draw what it holds and give up the rest`,
        );
        return;
      }
    }
    let charged = await chargeAIBatch(dbAdapter, {
      payer: batch.actsAs,
      charge: {
        kind: 'batched_ai',
        realm: batch.realm,
        runId: batch.runId,
        batchId: batch.batchId,
      },
      usd: batch.billedUsd,
      estimated: batch.billedAtEstimate === true,
    });
    log.info(
      `operator billed batch ${batchId}: ${batch.billedUsd} USD to ${batch.actsAs}${batch.billedAtEstimate ? ' at its estimate' : ''}${partial ? ', drawing what the balance holds' : ''}; ${charged}`,
    );
    switch (charged) {
      case 'charged':
      case 'already-charged':
        sendJSON(ctxt, 200, {
          batch: batchId,
          result: charged,
          payer: batch.actsAs,
          usd: batch.billedUsd,
        });
        return;
      case 'nothing-to-charge':
        await sendConflict(
          ctxt,
          `Nothing was charged for batch ${batchId}: ${batch.actsAs}'s balance holds nothing, or its cost rounds to no credit`,
        );
        return;
      case 'no-payer':
        await sendConflict(
          ctxt,
          `Nothing was charged for batch ${batchId}: ${batch.actsAs} has no users row`,
        );
        return;
    }
  };
}

// Records that a settled batch whose charge drew nothing won't be billed, and
// why, so it leaves the batches still to bill. Its cost stays unrecovered,
// and the cost coverage report still lists it.
export function handleWriteOffAIBatch({
  dbAdapter,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let batchId = requiredParam(ctxt, 'batch');
    let reason = requiredParam(ctxt, 'reason');
    if (!batchId || !reason) {
      await sendResponseForBadRequest(
        ctxt,
        'batch and reason params must be specified',
      );
      return;
    }
    let batch = await getAIBatch(dbAdapter, batchId);
    if (!batch) {
      await sendResponseForNotFound(ctxt, `There is no batch ${batchId}`);
      return;
    }
    if (batch.settledAt === null) {
      await sendConflict(
        ctxt,
        `Batch ${batchId} isn't settled: the settle job bills it once it ends`,
      );
      return;
    }
    let written = await writeOffAIBatch(dbAdapter, batchId, reason);
    if (!written) {
      let current = await getAIBatch(dbAdapter, batchId);
      await sendConflict(
        ctxt,
        current?.writtenOffAt
          ? `Batch ${batchId} was written off on ${current.writtenOffAt}: ${current.writeOffReason}`
          : `Batch ${batchId} is already charged, so there is nothing to write off`,
      );
      return;
    }
    log.info(
      `operator wrote off batch ${batchId} (${batch.billedUsd} USD to ${batch.actsAs}): ${written.writeOffReason}`,
    );
    sendJSON(ctxt, 200, {
      batch: batchId,
      writtenOffAt: written.writtenOffAt,
      reason: written.writeOffReason,
    });
  };
}

// Records a batch OpenRouter accepted that has no `ai_batches` row, from the
// Sentry event its submit sent when its outcome was unknown or its row could
// not be written: the run, the model, the request count, the estimate and the
// reservation it holds on the run's AI spending cap. The payer, realm and
// automation come from the run's row, or, when the row is gone with its
// realm, from params. The batch is read from OpenRouter first, and refused
// unless OpenRouter knows it with the event's model and request count, created
// no earlier than the run: that guards against a mistyped id and a batch
// matched to the wrong event. Its submit time, status and expiry come from
// what OpenRouter answers. Once recorded, the settle job bills it like any
// other.
export function handleRecordAIBatch({
  dbAdapter,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let batchId = requiredParam(ctxt, 'batch');
    let runId = requiredParam(ctxt, 'run');
    let estimateParam = requiredParam(ctxt, 'estimate');
    let reservation = requiredParam(ctxt, 'reservation');
    if (!batchId || !runId || !estimateParam || !reservation) {
      await sendResponseForBadRequest(
        ctxt,
        'batch, run, estimate and reservation params must be specified',
      );
      return;
    }
    let estimatedUsd = Number(estimateParam);
    if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) {
      await sendResponseForBadRequest(
        ctxt,
        `estimate must be a number of USD, 0 or more, not "${estimateParam}"`,
      );
      return;
    }
    if (await getAIBatch(dbAdapter, batchId)) {
      await sendConflict(ctxt, `Batch ${batchId} already has a row`);
      return;
    }
    let model = requiredParam(ctxt, 'model');
    let requestCount = Number(requiredParam(ctxt, 'requests'));
    if (!model || !Number.isInteger(requestCount) || requestCount < 1) {
      await sendResponseForBadRequest(
        ctxt,
        'model and requests params must be specified: the model and the request count the Sentry event for this batch names',
      );
      return;
    }

    if (!UUID.test(runId)) {
      await sendResponseForBadRequest(
        ctxt,
        `run must be an automation run id, not "${runId}"`,
      );
      return;
    }
    let payer: { actsAs: string; realm: string; automationId: string };
    // What the batch holds against its payer and caps until it settles: the
    // credits its reservation holds on the run, or, with the run's row gone,
    // twice its estimate, as admission counts a batch whose reservation is
    // gone.
    let reservedCredits = estimatedUsd * 2 * CREDITS_PER_USD;
    let run = await getAutomationRun(dbAdapter, runId);
    if (run) {
      let held = await creditsRunHoldsForAIReservation(
        dbAdapter,
        runId,
        reservation,
      );
      if (held === undefined) {
        await sendResponseForBadRequest(
          ctxt,
          `Run ${runId} holds no AI reservation ${reservation}. Check the run and reservation against the Sentry event for this batch`,
        );
        return;
      }
      let named = await batchNamingReservation(dbAdapter, runId, reservation);
      if (named) {
        await sendResponseForBadRequest(
          ctxt,
          `Batch ${named} already holds reservation ${reservation} of run ${runId}. A submit holds one reservation, so this Sentry event belongs to that batch`,
        );
        return;
      }
      reservedCredits = held;
      payer = {
        actsAs: run.actsAs,
        realm: run.realm,
        automationId: run.automationId,
      };
    } else {
      let actsAs = requiredParam(ctxt, 'acts_as');
      let realm = requiredParam(ctxt, 'realm');
      let automationId = requiredParam(ctxt, 'automation');
      if (!actsAs || !realm || !automationId) {
        await sendResponseForBadRequest(
          ctxt,
          `Run ${runId} has no row, so acts_as, realm and automation params must be specified`,
        );
        return;
      }
      payer = { actsAs, realm, automationId };
    }

    let answer = await callOpenRouterBatchAPI(dbAdapter, {
      url: openRouterBatchURL(batchId),
      method: 'GET',
    });
    if (answer.kind !== 'answered') {
      await sendResponseForError(
        ctxt,
        502,
        'Bad Gateway',
        `Could not read batch ${batchId} from OpenRouter: ${answer.kind === 'no-key' ? 'no system key covers the batches URL' : 'the call failed'}`,
      );
      return;
    }
    if (answer.status === 404) {
      await sendResponseForNotFound(
        ctxt,
        `OpenRouter doesn't know batch ${batchId}`,
      );
      return;
    }
    let listed =
      (answer.status >= 200 && answer.status < 300) || answer.status === 402
        ? readOpenRouterBatch(answer.json)
        : undefined;
    if (!listed || listed.id !== batchId) {
      await sendResponseForError(
        ctxt,
        502,
        'Bad Gateway',
        `OpenRouter answered ${answer.status} for batch ${batchId} with no batch`,
      );
      return;
    }
    let mismatches = [
      listed.model !== null && listed.model !== model
        ? `its model is ${listed.model}, not ${model}`
        : undefined,
      listed.total !== null && listed.total !== requestCount
        ? `it holds ${listed.total} requests, not ${requestCount}`
        : undefined,
      run && listed.createdAt && listed.createdAt < new Date(run.createdAt)
        ? `it was created at ${listed.createdAt.toISOString()}, before run ${runId} was`
        : undefined,
    ].filter((m): m is string => m !== undefined);
    if (mismatches.length > 0) {
      await sendResponseForBadRequest(
        ctxt,
        `Batch ${batchId} doesn't match this Sentry event: ${mismatches.join('; ')}`,
      );
      return;
    }
    let submittedAt = listed.createdAt ?? new Date();

    let batch = await recordAIBatch(dbAdapter, {
      batchId,
      runId,
      actsAs: payer.actsAs,
      realm: payer.realm as RealmIdentifier,
      automationId: payer.automationId as RealmResourceIdentifier,
      model,
      requestCount,
      estimatedUsd,
      runAIReservation: reservation,
      reservedCredits,
      deadline: new Date(
        submittedAt.getTime() + MAX_AI_BATCH_DEADLINE_SECONDS * 1000,
      ),
      expiresAt: listed.expiresAt,
      state: listed.status,
      submittedAt,
    });
    log.info(
      `operator recorded batch ${batchId} for run ${runId}, billed to ${batch.actsAs} at up to ${batch.estimatedUsd} USD once it settles`,
    );
    sendJSON(ctxt, 200, {
      batch: batchId,
      run: batch.runId,
      payer: batch.actsAs,
      estimatedUsd: batch.estimatedUsd,
    });
  };
}

function requiredParam(ctxt: Koa.Context, name: string): string | undefined {
  let value = ctxt.URL.searchParams.get(name)?.trim();
  return value ? value : undefined;
}

async function isAIBatchCharged(
  dbAdapter: DBAdapter,
  batchId: string,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    "SELECT 1 FROM credits_ledger WHERE charge_kind = 'batched_ai' AND batch_id =",
    param(batchId),
    'LIMIT 1',
  ]);
  return rows.length > 0;
}

async function batchNamingReservation(
  dbAdapter: DBAdapter,
  runId: string,
  reservationId: string,
): Promise<string | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT batch_id FROM ai_batches WHERE run_id =',
    param(runId),
    'AND run_ai_reservation =',
    param(reservationId),
    'LIMIT 1',
  ]);
  return row ? String(row.batch_id) : undefined;
}

// The credits a run's AI reservation holds, or undefined when the run holds
// no such reservation.
async function creditsRunHoldsForAIReservation(
  dbAdapter: DBAdapter,
  runId: string,
  reservationId: string,
): Promise<number | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT CAST(ai_reservations ->> CAST(',
    param(reservationId),
    'AS text) AS numeric) AS held FROM automation_runs WHERE id =',
    param(runId),
    'AND jsonb_exists(ai_reservations, CAST(',
    param(reservationId),
    'AS text))',
  ]);
  return row ? Number(row.held) : undefined;
}

async function sendConflict(ctxt: Koa.Context, message: string) {
  await sendResponseForError(ctxt, 409, 'Conflict', message);
}

function sendJSON(ctxt: Koa.Context, status: number, body: unknown) {
  ctxt.status = status;
  ctxt.set('Content-Type', SupportedMimeType.JSON);
  ctxt.body = JSON.stringify(body);
}
