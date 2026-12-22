import {
  CREDITS_PER_USD,
  aiBatchHoldEstimate,
  dbAdapterQuerier,
  getAIBatch,
  getAIBatchRequests,
  isLateAIBatch,
  isFinalAIBatchState,
  recordAIBatchFallback,
  listAIBatchesForRun,
  recordAIBatchReadByRun,
  recordAIBatchResultsRead,
  shrinkAutomationRunAIReservation,
  keepRunJournalAndBase,
  giveBackAIBatchRequestCalls,
  logger,
  recordAIBatch,
  recordAIBatchState,
  recordAIBatchSubmit,
  recordAIBatchSubmitReported,
  dropAIBatchSubmit,
  cancelRunPauseSparedForSubmit,
  type AIBatch,
  type AIBatchRequest,
  type AutomationRun,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  getAutomation,
  type AutomationRow,
} from '@cardstack/runtime-common/automations';
import * as Sentry from '@sentry/node';
import { outboundLogContext } from '../../lib/proxy-forward.ts';
import { outboundSettings } from '../../lib/outbound/client.ts';
import { currentPricing } from '../../lib/pricing.ts';
import { checkAutomationModel } from '../../lib/automation-models.ts';
import { settleAutomationRunAIRequest } from '../../lib/automation-ai-spending.ts';
import {
  endRunForCredits,
  insufficientCreditsForAIMessage,
  reserveRunAICreditsWithinBalance,
} from '../../lib/automation-spending.ts';
import { realmServerAutomationChangeReporter } from '../../lib/run-change-reporter.ts';
import {
  estimateAIBatch,
  openRouterModelsRealmURL,
} from '../../lib/ai-batch-estimate.ts';
import {
  MAX_AI_BATCH_DEADLINE_SECONDS,
  OPENROUTER_BATCHES_URL,
  callOpenRouterBatchAPI,
  AI_BATCH_WEBHOOK_SECRET_NAME,
  aiBatchCallbackURL,
  callbackURLNamingSecret,
  openRouterBatchSubmitBody,
  openRouterBatchURL,
  readOpenRouterBatch,
} from '../../lib/openrouter-batches.ts';
import { readPlatformSecret } from '../../lib/platform-secrets.ts';
import { aiBatchSubmitsEnabled } from '../../lib/ai-batch-submits-config.ts';
import {
  countRunCall,
  readRunDeclaration,
} from '@cardstack/runtime-common/automation-run-limits';
import {
  boxelCreditsText,
  creditsText,
} from '@cardstack/runtime-common/automation-spend';
import { RUN_MILESTONE_MAX_NAME_CHARS } from '@cardstack/runtime-common/automation-run-milestones';
import { logRunPlatformLine } from '@cardstack/runtime-common/automation-run-log';
import {
  MAX_RUN_BATCHES,
  MAX_RUN_JOURNAL_CHARS,
  getRunJournal,
  isRunJournalEntry,
  runJournalChars,
  type RunBatchAnswers,
  type RunJournalEntry,
  type RunJournalRead,
} from '@cardstack/runtime-common/automation-run-journal';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { RunRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type {
  ServerDescriptor,
  ServerPosture,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  conflict,
  forbidden,
  invalidInput,
  notFound,
  refuseOrFail,
  refusalOrFailure,
  tooEarly,
  unprocessable,
} from '../work-refusals.ts';

const log = logger('ai-batches');

// The batch path: an automation run's submit and status calls to
// OpenRouter's Batch API, sent with the platform's OpenRouter key (ADR 030),
// and its journal read, as procedures (`submitAIBatch`, `readAIBatch`,
// `readRunJournal`). Their routes' codecs are in
// `handlers/handle-ai-batches.ts`.
//
// Only an automation run reaches them, admitted by the realm server's Clear
// (`clear.ts`): a running run that its token's attempt still owns, whose
// identity's sessions haven't been revoked since the token was minted, and
// who is still a direct writer of its realm. An interactive session is
// refused: someone waiting for an answer gains nothing from a batch. A Preview's submit is refused too: a
// Preview sends its AI requests at the normal price (ADR 030 §1.1), and its
// minimum balance counts its AI once on that basis. A submit also needs the
// automation's payer to have turned on `batchedAI` when they switched it on
// or last resumed it (the automation row's caps snapshot); a status read
// doesn't, so a run can always read a batch that is already paid for.
//
// A submit is refused when the realm server turns batch submits off
// (`AI_BATCH_SUBMITS_ENABLED=false`, `aiBatchSubmitsEnabled`). A status read
// or a journal read never is, so a batch already submitted can always be
// read. A refused submit costs the run nothing: its tab sends the requests
// at the normal price and the pass goes on.
//
// A submit ends a pass (ADR 030 §1.2): it carries the run's journal, which
// the realm server keeps for the run's next pass, with each request of the
// batch as an entry its answer will fill in (`readRunJournal`), and it
// records the batch's requests and the run milestone the pass was in.
//
// A run submits at most `MAX_RUN_BATCHES` batches, whichever attempts send
// them, and none while an earlier batch of it has had no pass read its
// answers (ADR 030 §1.7).
//
// A batch counts each of its requests against the run's `resolveCalls` cap,
// as a plain `resolve` counts its one. A batch that would pass the cap ends
// the run at the cap, as a plain `resolve` past it does, and nothing is sent.
//
// A submit charges nothing. OpenRouter reports a batch's cost only once it
// ends, so the submit records the batch (its run, the person that run acts
// as, its request count, the most it can cost, its deadline and its status)
// for the settle job to bill. A batch can't be canceled, so a recorded batch
// is always billed. Before it is sent, the batch reserves its requests' worst
// case at the model's batch price plus their worst case at the listed price,
// for the requests a late batch's run sends at the normal price, on the run's
// AI spending cap, in one statement (ADR 067 §1.1), and a batch that would
// pass the cap is refused. The reservation is released when the batch isn't submitted, and
// otherwise held on the batch's row for the settle job to settle.

interface SubmitBody {
  model?: unknown;
  // How long the run waits for the results at most, in seconds.
  deadlineSeconds?: unknown;
  // The run milestone the pass was in.
  milestone?: unknown;
  requests?: unknown;
  // The run's journal (`RunJournalEntry[]`).
  journal?: unknown;
}

interface BatchRequest {
  customId: string;
  body: Record<string, unknown>;
}

// What the batch procedures read: the database; the virtual network, which
// resolves the models realm and the automation's card; the definitions, which
// a submit reads the card's `batchedAI` from; this server's URL, which a
// submit's `callback_url` is built on (`aiBatchCallbackURL`), none for a
// server that isn't deployed; and whoever is told when a batch passes its
// run's `resolveCalls` cap, which ends the run.
export type AIBatchHost = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'virtualNetwork'
  | 'definitionLookup'
  | 'serverURL'
  | 'reportRunChange'
> &
  // Mounts a run's realm to tell its direct writers when ending the run for
  // credits moves its automation to waiting for credits.
  Partial<Pick<RealmServerDeps, 'reconciler'>>;

// Who may call: only an automation run, as the person it acts as, admitted
// by the realm server's Clear (`clear.ts`), which reads the run's row on
// every call. A refusal is worded for a batch call, and a run Clear finds
// not running is refused 403, not 401: its token is good, its run is over.
const BATCH_POSTURE = {
  callers: 'run',
  messages: {
    anonymous: 'A batch call needs an automation run token',
    notACaller:
      'Batched AI is only for automation runs: a batch call needs an automation run token',
    run: {
      revoked: 'The automation run token has been revoked',
      notRunning: {
        message: (why, state) =>
          why === 'missing'
            ? 'There is no such run'
            : why === 'superseded'
              ? 'Another attempt owns the run, so this token makes no more calls'
              : `The run is ${state}, so it can't make batch calls`,
        forbidden: true,
      },
      mismatch: 'The automation run token is invalid or has expired',
    },
  },
} as const satisfies ServerPosture<'run'>;

// The words a batch route answers a run token that doesn't verify with, at
// its Identify (`runTokenMiddleware`).
export const INVALID_BATCH_RUN_TOKEN =
  'The automation run token is invalid or has expired';

export const submitAIBatchDescriptor = {
  name: 'submitAIBatch',
  level: 'write',
  target: 'caller',
  posture: BATCH_POSTURE,
} as const satisfies ServerDescriptor<'run'>;

export const readAIBatchDescriptor = {
  name: 'readAIBatch',
  level: 'read',
  target: 'caller',
  posture: BATCH_POSTURE,
} as const satisfies ServerDescriptor<'run'>;

export const readRunJournalDescriptor = {
  name: 'readRunJournal',
  level: 'read',
  target: 'caller',
  posture: BATCH_POSTURE,
} as const satisfies ServerDescriptor<'run'>;

// A submit's input: the request body's text, which the work parses only
// after the checks that need no body, so those refuse first.
export interface SubmitAIBatchInput {
  body: string;
}

// A status read's input: the batch the URL names.
export interface ReadAIBatchInput {
  batchId: string;
}

// What OpenRouter answered a submit or a status read, as the route passes
// it on.
export interface OpenRouterBatchAnswer {
  status: number;
  text: string;
}

export const submitAIBatch: ServerProcedure<
  SubmitAIBatchInput,
  OpenRouterBatchAnswer,
  'run',
  AIBatchHost
> = defineProcedure(submitAIBatchDescriptor, submitAIBatchRun);

export const readAIBatch: ServerProcedure<
  ReadAIBatchInput,
  OpenRouterBatchAnswer,
  'run',
  AIBatchHost
> = defineProcedure(readAIBatchDescriptor, readAIBatchRun);

export const readRunJournal: ServerProcedure<
  Record<string, never>,
  RunJournalRead,
  'run',
  AIBatchHost
> = defineProcedure(readRunJournalDescriptor, readRunJournalRun);

// The batch webhook's signing secret, which a submit's `callback_url` names
// by fingerprint (`callbackURLNamingSecret`); the secret itself is never sent.
// When it can't be read the submit goes on with the bare URL, whose
// deliveries are refused, and the minute tick reads the batch's status.
async function readWebhookSigningSecret(
  dbAdapter: DBAdapter,
): Promise<string | undefined> {
  try {
    return await readPlatformSecret(dbAdapter, AI_BATCH_WEBHOOK_SECRET_NAME);
  } catch (error) {
    log.warn(
      `could not read the batch webhook signing secret, so this batch's callback URL names no signing key and its webhook will be refused:`,
      error,
    );
    return undefined;
  }
}

async function submitAIBatchRun(
  input: SubmitAIBatchInput,
  clearance: ServerClearance<RunRequester>,
  host: AIBatchHost,
): Promise<OpenRouterBatchAnswer | Refusal> {
  let { dbAdapter, virtualNetwork } = host;
  let caller = await batchCaller(clearance, host);
  if (isRefusal(caller)) {
    return caller;
  }
  let { requester } = clearance;
  let { run, automation, attempt } = caller;
  if (!aiBatchSubmitsEnabled()) {
    return forbidden(
      requester,
      "Batched AI isn't turned on on this realm server, so it submits no batches",
    );
  }
  if (run.dryRun) {
    return forbidden(
      requester,
      'A Preview sends its batched requests at the normal price, so it submits no batches',
    );
  }
  // The automation opts in through its card (ADR 030 §1.1), and its payer
  // agreed to it in the caps snapshot. The snapshot keeps `batchedAI` on
  // after the card turns it off, so the card is read too: a pass that
  // started before the card turned batching off can't submit a batch. A
  // card whose declaration no longer reads pauses the automation as
  // `invalid-declaration`, which leaves running passes to finish: the card
  // no longer says it opts in, so their submits are refused. A deleted card
  // removes the automation, which cancels its runs.
  let card = automation.capsSnapshot.batchedAI
    ? await readRunDeclaration({
        dbAdapter,
        definitionLookup: host.definitionLookup,
        virtualNetwork,
        automationId: run.automationId,
      })
    : undefined;
  let cardBroken =
    automation.state === 'paused' &&
    automation.pauseReason === 'invalid-declaration';
  if (
    !automation.capsSnapshot.batchedAI ||
    cardBroken ||
    (card?.ok && !card.declaration.batchedAI)
  ) {
    return forbidden(
      requester,
      "This automation hasn't turned on batched AI, so its runs can't submit batches",
    );
  }
  // A run's batches are bounded across its attempts, so an attempt that
  // takes over a pass whose batch is already submitted can't submit, and
  // pay for, a second one of the same requests.
  let earlier = await listAIBatchesForRun(dbAdapter, run.id);
  if (earlier.length >= MAX_RUN_BATCHES) {
    return conflict(
      requester,
      `This run has submitted ${earlier.length} batches, and a run submits at most ${MAX_RUN_BATCHES}`,
    );
  }
  let unanswered = earlier.find(
    (batch) => !batch.resultsReadAt && !isLateAIBatch(batch),
  );
  if (unanswered) {
    return conflict(
      requester,
      `This run has batch ${unanswered.batchId}, whose answers no pass has read yet, so it submits no other`,
    );
  }

  if (!currentPricing()) {
    throw new ProcedureFailure(
      503,
      'The realm server has no prices configured, so it submits no batches',
    );
  }

  let submit = readSubmit(requester, input.body);
  if (isRefusal(submit)) {
    return submit;
  }
  let { model, deadlineSeconds, milestone, requests, journal } = submit;

  let modelsRealmURL = openRouterModelsRealmURL(virtualNetwork);
  if (!modelsRealmURL) {
    throw new ProcedureFailure(
      503,
      'The realm server has no model prices, so it submits no batches',
    );
  }
  let estimated = await estimateAIBatch(
    dbAdapter,
    modelsRealmURL,
    model,
    requests.map(({ body }) => JSON.stringify(body)),
  );
  if (!estimated.ok) {
    return unprocessable(requester, estimated.message);
  }
  let allowed = await checkAutomationModel(dbAdapter, virtualNetwork, model);
  if (!allowed.ok) {
    return refuseOrFail(
      refusalOrFailure(requester, allowed.status, allowed.message),
    );
  }

  let reserved = await reserveBatch(requester, host, {
    run,
    attempt,
    // The caps admission recorded for the run, or the caps snapshot for a
    // run with none recorded.
    aiCreditsCap: run.heldCaps?.aiCredits ?? automation.capsSnapshot.aiCredits,
    batchCredits: estimated.estimate.usd * CREDITS_PER_USD,
    listedCredits: estimated.listedCredits,
    requestCount: requests.length,
    model,
  });
  if (isRefusal(reserved)) {
    return reserved;
  }
  let { reservationId, reservedCredits, heldCredits } = reserved;
  let release = () =>
    settleAutomationRunAIRequest(dbAdapter, {
      runId: run.id,
      reservationId,
      costInUsd: 0,
    });
  let counted = await countRunCall(
    dbAdapter,
    { runId: run.id, attempt, automationId: run.automationId },
    'resolveCalls',
    run.heldCaps?.resolveCalls ?? automation.capsSnapshot.resolveCalls,
    host.reportRunChange,
    requests.length,
  );
  if (!counted.ok) {
    await release();
    return forbidden(
      requester,
      `${counted.error.detail}: a batch of ${requests.length} requests counts ${requests.length} AI requests`,
    );
  }
  // What an operator needs to record a batch that may have been submitted
  // with no row (`/_grafana-record-ai-batch`). Every report of such a
  // submit carries the `ai-batch-submit` tag, whatever its title, so an
  // operator finds them all with one Sentry search.
  let unrecorded = {
    runId: run.id,
    actsAs: run.actsAs,
    realm: run.realm,
    automationId: run.automationId,
    model,
    requestCount: requests.length,
    estimatedUsd: estimated.estimate.usd,
    runAIReservation: reservationId,
  };
  // The submit is recorded before it is sent, so a process stop before
  // its outcome is known leaves a record the settle job reports. A submit
  // that can't be recorded isn't sent.
  try {
    await recordAIBatchSubmit(dbAdapter, {
      ...unrecorded,
      // The submit waits for OpenRouter's answer at most the outbound
      // total timeout, so the settle job knows when no live handler can
      // still close the record.
      answerBy: new Date(Date.now() + outboundSettings().totalTimeoutMs),
    });
  } catch (error) {
    await release();
    log.error(`could not record the batch submit of run ${run.id}`, error);
    throw new ProcedureFailure(
      500,
      'The batch submit could not be recorded, so it was not sent',
    );
  }
  let submitKnown = () => closeSubmitRecord(dbAdapter, reservationId, 'drop');
  // A submit that sent nothing, or that OpenRouter refused, leaves a first
  // pass that a pause left running only for this submit with no batch to
  // wait on: it is canceled now, while the submit's record still says it
  // was spared for it, as the pause would have canceled it (ADR 030 §1.5).
  let submitRefused = async () => {
    let canceled = await cancelRunPauseSparedForSubmit(
      dbAdapter,
      run.id,
      attempt,
    );
    if (canceled) {
      await host.reportRunChange?.(run.id);
    }
    await submitKnown();
  };
  let submitReported = () =>
    closeSubmitRecord(dbAdapter, reservationId, 'reported');

  let deadline = new Date(Date.now() + deadlineSeconds * 1000);
  let callbackBase = aiBatchCallbackURL(host.serverURL);
  let callbackURL = callbackBase
    ? callbackURLNamingSecret(
        callbackBase,
        await readWebhookSigningSecret(dbAdapter),
      )
    : undefined;
  let answer = await sendToOpenRouter(requester, dbAdapter, {
    url: OPENROUTER_BATCHES_URL,
    method: 'POST',
    body: openRouterBatchSubmitBody({ model, requests, callbackURL }),
  });
  if (answer.kind === 'not-sent') {
    await release();
    await submitRefused();
    return refuseOrFail(answer.outcome);
  }
  if (answer.kind === 'unknown') {
    // The submit went out and its outcome is unknown, so a batch may exist
    // that is paid for and recorded nowhere. The reservation stays held.
    let message = `batch submit outcome unknown for run ${run.id} (acting as ${run.actsAs}, ${requests.length} requests to ${model}, estimated at ${estimated.estimate.usd} USD): OpenRouter may have accepted a batch that nothing records`;
    log.error(message, answer.error);
    Sentry.captureException(answer.error, {
      tags: { 'ai-batch-submit': 'outcome-unknown' },
      extra: unrecorded,
    });
    await submitReported();
    return refuseOrFail(answer.outcome);
  }
  let { status, json, text } = answer;
  if (status >= 500) {
    // A 5xx says only that something between here and OpenRouter stopped
    // waiting (a 502, a 504, or Cloudflare's 524 when OpenRouter takes too
    // long), not that no batch was created. The outcome is unknown, as for
    // a timeout, so the reservation stays held.
    let message = `batch submit outcome unknown for run ${run.id}: OpenRouter answered ${status}, so a batch may exist that nothing records`;
    log.error(message);
    Sentry.captureMessage(message, {
      level: 'error',
      tags: { 'ai-batch-submit': 'outcome-unknown' },
      extra: unrecorded,
    });
    await submitReported();
    return { status, text };
  }
  if (status < 200 || status >= 300) {
    // OpenRouter refused the batch (a 402 when the platform's OpenRouter
    // balance can't cover it, a 400 for a body it won't take): nothing was
    // submitted, so nothing is recorded or reserved.
    await release();
    await submitRefused();
    log.warn(
      `OpenRouter refused a batch for run ${run.id} with status ${status}`,
    );
    return { status, text };
  }
  let batch = readOpenRouterBatch(json);
  if (!batch) {
    // OpenRouter accepted something and answered with no batch id, so the
    // batch, if one exists, can't be recorded or billed.
    let message = `batch submit outcome unknown for run ${run.id}: OpenRouter accepted the submit but its answer names no batch, so it can't be recorded for billing`;
    log.error(message);
    Sentry.captureMessage(message, {
      level: 'error',
      tags: { 'ai-batch-submit': 'outcome-unknown' },
      extra: unrecorded,
    });
    await submitReported();
    throw new ProcedureFailure(
      500,
      'OpenRouter answered the batch submit with no batch',
    );
  }
  try {
    await recordAIBatch(dbAdapter, {
      batchId: batch.id,
      runId: run.id,
      actsAs: run.actsAs,
      realm: run.realm,
      automationId: run.automationId,
      model,
      requestCount: requests.length,
      ...(milestone ? { milestone } : {}),
      requests,
      estimatedUsd: estimated.estimate.usd,
      runAIReservation: reservationId,
      reservedCredits,
      heldCredits,
      deadline,
      expiresAt: batch.expiresAt,
      state: batch.status,
    });
    await submitKnown();
  } catch (error) {
    // The batch is submitted and will be charged to the platform, but
    // nothing records it to bill. Reported with everything needed to
    // record it.
    let message = `OpenRouter batch ${batch.id} for run ${run.id} (acting as ${run.actsAs}, estimated at ${estimated.estimate.usd} USD) was submitted but could not be recorded for billing`;
    log.error(message, error);
    Sentry.captureException(error, {
      tags: { 'ai-batch-submit': 'not-recorded' },
      extra: { batchId: batch.id, ...unrecorded },
    });
    await submitReported();
    throw new ProcedureFailure(
      500,
      'The batch was submitted but could not be recorded',
    );
  }
  // The run's journal and the files its pass staged become what its next
  // pass replays and starts from, together, once the batch is recorded.
  let kept: boolean;
  try {
    kept = await keepRunJournalAndBase(dbAdapter, run.id, attempt, journal);
  } catch (error) {
    log.error(`could not keep the journal of run ${run.id}`, error);
    kept = false;
  }
  if (!kept) {
    // The batch is submitted and recorded for billing, but the run can't
    // wait on it: the tab sends the requests at the normal price.
    let message = `OpenRouter batch ${batch.id} for run ${run.id} was submitted, but the run's journal could not be kept, so the run sends its requests at the normal price`;
    log.error(message);
    Sentry.captureMessage(message, {
      level: 'error',
      tags: { 'ai-batch-submit': 'journal-not-kept' },
      extra: { batchId: batch.id, runId: run.id },
    });
    throw new ProcedureFailure(500, message);
  }
  log.info(
    `run ${run.id} submitted batch ${batch.id}: ${requests.length} requests to ${model}, estimated at ${estimated.estimate.usd} USD priced as ${estimated.estimate.pricedAs}, deadline ${deadline.toISOString()}`,
  );
  return { status, text };
}

async function readAIBatchRun(
  { batchId }: ReadAIBatchInput,
  clearance: ServerClearance<RunRequester>,
  host: AIBatchHost,
): Promise<OpenRouterBatchAnswer | Refusal> {
  let { dbAdapter } = host;
  let caller = await batchCaller(clearance, host);
  if (isRefusal(caller)) {
    return caller;
  }
  let { requester } = clearance;
  let { run } = caller;
  let batch = batchId ? await getAIBatch(dbAdapter, batchId) : undefined;
  // A run reads only its own automation's batches: the run that submitted
  // one, and the follow-up that picks up its results. Another automation's
  // batch reads as missing, so its existence isn't disclosed.
  if (!batch || batch.automationId !== run.automationId) {
    return notFound(requester, `There is no batch ${batchId}`);
  }
  let answer = await sendToOpenRouter(requester, dbAdapter, {
    url: openRouterBatchURL(batch.batchId),
    method: 'GET',
  });
  if (answer.kind !== 'answered') {
    if (answer.kind === 'unknown') {
      Sentry.captureException(answer.error, {
        extra: { batchId: batch.batchId, runId: run.id },
      });
    }
    return refuseOrFail(answer.outcome);
  }
  let { status, json, text } = answer;
  if (status >= 200 && status < 300) {
    let read = readOpenRouterBatch(json);
    if (read && read.id === batch.batchId) {
      await recordAIBatchState(dbAdapter, batch.batchId, {
        state: read.status,
        expiresAt: read.expiresAt,
        finalizedAt: read.finalizedAt,
      });
      // A run that reads the batch still open at or after its deadline
      // sends the same requests at the normal price (ADR 030 §1.3), so the
      // batch is late from then on: its results are discarded rather than
      // used twice. It is still billed.
      let recorded = await recordAIBatchReadByRun(dbAdapter, batch.batchId);
      let results = (json as { results?: unknown }).results;
      if (recorded && isLateAIBatch(recorded) && results != null) {
        log.info(
          `batch ${batch.batchId} ended after a run read it still open past its deadline, at ${recorded.deadlineMissedAt}, so its results are discarded`,
        );
        text = JSON.stringify({ ...(json as object), results: null });
      }
    }
  }
  return { status, text };
}

// A later pass of a run that waited on a batch reads the run's journal
// before its script runs (ADR 030 §1.3, §1.6), with the run's token, which
// names the run. It answers a `RunJournalRead`: the journal the run's last
// batch carried, and, when the journal waits on that batch's answers, the
// batch:
//
// - A batch OpenRouter reports completed, with its results, that isn't late:
//   each request gets its result, by its `customId`, as OpenRouter's chat
//   completion for it or the error it got, with its body, which the pass
//   reads the result against, as `realm.resolve` reads its answer.
// - Any other batch is late: it was still open, or failed, expired or was
//   canceled, or OpenRouter no longer holds it (`410`, 30 days after submit),
//   or it couldn't be read after a few tries, or an earlier read already fell
//   back. Each request carries its body, which the pass sends at the normal
//   price, and the batch gives back the half of its reservation it held for
//   that. A batch whose row says it completed, and that can't be read, is
//   answered 503 instead: its results must be used, so the tab asks again,
//   and the run goes back to waiting when none of its tries reads the batch.
async function readRunJournalRun(
  _input: Record<string, never>,
  clearance: ServerClearance<RunRequester>,
  host: AIBatchHost,
): Promise<RunJournalRead | Refusal> {
  let { dbAdapter } = host;
  let caller = await batchCaller(clearance, host);
  if (isRefusal(caller)) {
    return caller;
  }
  let { requester } = clearance;
  let { run } = caller;
  let journal = await getRunJournal(dbAdapter, run.id);
  if (!journal) {
    return notFound(
      requester,
      'This run has no journal: it never waited on a batch',
    );
  }
  let waiting = journal.entries.some(
    (entry) =>
      entry.customId !== undefined &&
      entry.value === undefined &&
      entry.error === undefined,
  );
  let [batch] = waiting
    ? (await listAIBatchesForRun(dbAdapter, run.id)).slice(-1)
    : [];
  if (!batch) {
    return { entries: journal.entries, batch: null };
  }
  let [requests, read] = await Promise.all([
    getAIBatchRequests(dbAdapter, batch.batchId),
    readBatchResults(dbAdapter, batch),
  ]);
  let current = (await getAIBatch(dbAdapter, batch.batchId)) ?? batch;
  if (
    read.state === 'unread' &&
    current.state === 'completed' &&
    !isLateAIBatch(current)
  ) {
    // The batch completed and OpenRouter still holds its results, which
    // the run must use (ADR 030 §1.5): the tab asks again, and the run
    // goes back to waiting when none of its tries reads the batch, rather
    // than paying for its requests twice.
    throw new ProcedureFailure(
      503,
      `Batch ${batch.batchId} completed, and OpenRouter couldn't be read for its results; ask again`,
    );
  }
  if (
    !isLateAIBatch(current) &&
    !isFinalAIBatchState(current.state) &&
    Date.parse(current.deadline) > Date.now()
  ) {
    // The batch is still being answered and its deadline hasn't come, as
    // for an attempt that took the pass over right after its submit: the
    // run waits on it again rather than sending its requests at the normal
    // price.
    return tooEarly(
      requester,
      `Batch ${batch.batchId} is still being answered, and its deadline is ${current.deadline}`,
    );
  }
  let late = !read.results || isLateAIBatch(current);
  if (late) {
    // No later attempt switches to the batch's results once its requests
    // have gone at the normal price.
    let firstFallback = !isLateAIBatch(current);
    await recordAIBatchFallback(dbAdapter, batch.batchId);
    if (firstFallback) {
      // The requests reserve their own normal-price cost as the pass sends
      // them, so the batch keeps only what it can still be billed.
      await shrinkAutomationRunAIReservation(
        dbAdapter,
        run.id,
        batch.runAIReservation,
        batch.estimatedUsd * CREDITS_PER_USD,
      );
      await giveBackAIBatchRequestCalls(dbAdapter, run.id, batch.requestCount);
    }
  }
  let answer: RunJournalRead = {
    entries: journal.entries,
    batch: {
      id: batch.batchId,
      late,
      state: read.state,
      requests: batchAnswers(batch, requests, late ? undefined : read.results),
    },
  };
  let count = answer.batch!.requests.length;
  await logRunPlatformLine(dbAdapter, run.id, {
    kind: 'trigger',
    level: late ? 'warn' : 'info',
    message: late
      ? `Batch ${batch.batchId} has no results to give (${describeLate(read.state, current)}), so the run sends its ${count} AI request${count === 1 ? '' : 's'} at the normal price`
      : `Batch ${batch.batchId} completed, and the run picks up its ${count} result${count === 1 ? '' : 's'}`,
    data: { batch: batch.batchId, late, state: read.state },
  });
  if (!late) {
    // What the console reads a batch as completed from, recorded once the
    // answer that carries the results is built, so a batch reads completed
    // only when its follow-up gets the results.
    await recordAIBatchResultsRead(dbAdapter, batch.batchId);
  }
  return answer;
}

// How long the journal's read waits before each retry of a batch OpenRouter
// couldn't answer for. A batch whose row says it completed is answered 503
// when the read still fails; any other falls back to the normal price.
const FOLLOW_UP_READ_RETRY_MS = [500, 2000];

// The batch's status as OpenRouter reports it now, recorded on its row, and
// its results when it completed with them. `gone` when OpenRouter no longer
// holds the batch; `unread` when it couldn't be read, after the retries.
async function readBatchResults(
  dbAdapter: DBAdapter,
  batch: AIBatch,
): Promise<{ state: string; results?: unknown[] }> {
  for (let retry = 0; ; retry++) {
    let { final, ...read } = await readBatchOnce(dbAdapter, batch);
    if (
      read.state !== 'unread' ||
      final ||
      retry >= FOLLOW_UP_READ_RETRY_MS.length
    ) {
      return read;
    }
    await new Promise((wake) =>
      setTimeout(wake, FOLLOW_UP_READ_RETRY_MS[retry]),
    );
  }
}

// One read of the batch. `final` marks an `unread` a retry can't change: no
// OpenRouter key, a call the outbound guard refused before sending it, or a
// 4xx other than a rate limit.
async function readBatchOnce(
  dbAdapter: DBAdapter,
  batch: AIBatch,
): Promise<{ state: string; results?: unknown[]; final?: boolean }> {
  let answer = await callOpenRouterBatchAPI(dbAdapter, {
    url: openRouterBatchURL(batch.batchId),
    method: 'GET',
  });
  if (answer.kind !== 'answered') {
    log.warn(
      `could not read batch ${batch.batchId} for its run: ${answer.kind === 'no-key' ? 'no OpenRouter key for batches' : String((answer.error as Error)?.message ?? answer.error)}`,
    );
    return {
      state: 'unread',
      final: answer.kind === 'no-key' || !answer.sent,
    };
  }
  let { status, json } = answer;
  if (status === 404 || status === 410) {
    return { state: 'gone' };
  }
  let read =
    status >= 200 && status < 300 ? readOpenRouterBatch(json) : undefined;
  if (!read || read.id !== batch.batchId) {
    log.warn(
      `could not read batch ${batch.batchId} for its run: OpenRouter answered ${status}`,
    );
    return {
      state: 'unread',
      final: status >= 400 && status < 500 && status !== 429,
    };
  }
  await recordAIBatchState(dbAdapter, batch.batchId, {
    state: read.status,
    expiresAt: read.expiresAt,
    finalizedAt: read.finalizedAt,
  });
  let results = (json as { results?: unknown }).results;
  return read.status === 'completed' && Array.isArray(results)
    ? { state: read.status, results }
    : { state: read.status };
}

// Each of the batch's requests, by its `customId`, with its result when
// `results` is given. A request whose body is no longer held, or that the
// results don't answer, carries the error that says so.
function batchAnswers(
  batch: AIBatch,
  requests: AIBatchRequest[] | undefined,
  results: unknown[] | undefined,
): RunBatchAnswers['requests'] {
  if (!requests) {
    return Array.from({ length: batch.requestCount }, (_, index) => ({
      customId: String(index),
      error: `The platform no longer holds the requests of batch ${batch.batchId}, so this request has no answer`,
    }));
  }
  let byId = new Map<string, Record<string, any>>();
  for (let result of results ?? []) {
    let entry = result as Record<string, any> | null;
    if (entry && typeof entry.custom_id === 'string') {
      byId.set(entry.custom_id, entry);
    }
  }
  return requests.map(({ customId, body }) => {
    if (!results) {
      return { customId, body };
    }
    let result = byId.get(customId);
    if (!result) {
      return {
        customId,
        body,
        error: 'The batch has no answer for this request',
      };
    }
    if (result.error) {
      return {
        customId,
        body,
        error: `OpenRouter failed this request in the batch: ${String(result.error.message ?? JSON.stringify(result.error))}`,
      };
    }
    let status = result.response?.status_code;
    let answer = result.response?.body;
    if (typeof status === 'number' && (status < 200 || status >= 300)) {
      return {
        customId,
        body,
        error: `OpenRouter answered this request in the batch with ${status}${answer?.error?.message ? `: ${answer.error.message}` : ''}`,
      };
    }
    if (answer === undefined || answer === null) {
      return {
        customId,
        body,
        error: 'The batch answered this request with no body',
      };
    }
    return { customId, body, answer };
  });
}

// Why a late batch has no results to give, for the run's log.
function describeLate(state: string, batch: AIBatch): string {
  switch (state) {
    case 'gone':
      return 'OpenRouter no longer holds it';
    case 'unread':
      return "it couldn't be read from OpenRouter";
    case 'completed':
      return batch.deadlineMissedAt
        ? `its requests were already sent at the normal price, at ${batch.deadlineMissedAt}`
        : 'OpenRouter gave no results for it';
    case 'failed':
    case 'expired':
    case 'cancelled':
      return `it ${state === 'cancelled' ? 'was canceled' : state}`;
    default:
      return `it is still ${state} past its deadline, ${batch.deadline}`;
  }
}

// The run a batch call comes from, which Clear admitted (`clear.ts`, the
// run's admission), and its automation, which must still be switched on: a
// fact about the work, not about who is calling, so it is the work's to
// refuse.
async function batchCaller(
  clearance: ServerClearance<RunRequester>,
  { dbAdapter }: Pick<AIBatchHost, 'dbAdapter'>,
): Promise<
  { run: AutomationRun; automation: AutomationRow; attempt: number } | Refusal
> {
  let admitted = clearance.admittedRun;
  if (!admitted) {
    throw new Error('a run is cleared with the run Clear admitted');
  }
  let { row: run, attempt } = admitted;
  let automation = await getAutomation(dbAdapter, run.automationId);
  if (!automation) {
    return forbidden(
      clearance.requester,
      "The run's automation isn't switched on, so its runs can't make batch calls",
    );
  }
  return { run, automation, attempt };
}

// Reserves the batch on the run's AI spending cap, in one statement, at its
// requests' worst case at the batch price plus their worst case at the
// model's listed price: once for the batch, and once for the normal-price
// requests it falls back to when it misses its deadline (ADR 067 §1.1).
// Returns the reservation's id and the credits it holds, or the refusal when
// the batch would pass the cap or the run can no longer make AI requests.
async function reserveBatch(
  requester: RunRequester,
  host: AIBatchHost,
  {
    run,
    attempt,
    aiCreditsCap,
    batchCredits,
    listedCredits,
    requestCount,
    model,
  }: {
    run: AutomationRun;
    attempt: number;
    aiCreditsCap: number;
    batchCredits: number;
    listedCredits: number;
    requestCount: number;
    model: string;
  },
): Promise<
  | { reservationId: string; reservedCredits: number; heldCredits: number }
  | Refusal
> {
  let { dbAdapter } = host;
  let credits = batchCredits + listedCredits;
  // The cap counts the batch's worst case; the balance, its estimate.
  let held = await aiBatchHoldEstimate(
    dbAdapterQuerier(dbAdapter),
    run.automationId,
    model,
    requestCount,
    credits,
  );
  let reservation = await reserveRunAICreditsWithinBalance(dbAdapter, {
    runId: run.id,
    credits,
    cap: aiCreditsCap,
    held,
  });
  switch (reservation.kind) {
    case 'insufficient-credits': {
      // The run ends rather than send the batch's requests at the normal
      // price, which would cost twice the batch.
      let message = insufficientCreditsForAIMessage(
        `this batch of ${requestCount} requests`,
        held,
        { estimated: held < credits },
      );
      await endRunForCredits(dbAdapter, { runId: run.id, attempt }, message, {
        reportRunChange: host.reportRunChange,
        ...(host.reconciler
          ? {
              reportAutomationChange: realmServerAutomationChangeReporter({
                virtualNetwork: host.virtualNetwork,
                reconciler: host.reconciler,
              }),
            }
          : {}),
      });
      return forbidden(requester, `${message} Boxel ended the run.`);
    }
    case 'reserved':
      return {
        reservationId: reservation.reservationId,
        reservedCredits: credits,
        heldCredits: held,
      };
    case 'over-cap': {
      let { aiCreditsSpent, aiCreditsReserved } = reservation.run;
      return forbidden(
        requester,
        `This run will reach its AI spending limit of ${boxelCreditsText(aiCreditsCap)}. ` +
          `This batch of ${requestCount} requests could cost up to ${creditsText(credits, { roundUp: true })} (its most at the batch price, plus its most at the normal price in case the batch misses its deadline), ` +
          `which would bring the run’s AI spending to ${creditsText(aiCreditsSpent + aiCreditsReserved + credits, { roundUp: true })}. ` +
          `A realm administrator can raise the AI spending limit in this automation.`,
      );
    }
    case 'not-running':
      return forbidden(
        requester,
        `The run is ${reservation.run.state}, so it can't make AI requests`,
      );
    case 'missing':
      return forbidden(requester, 'There is no such run');
  }
}

function readSubmit(
  requester: RunRequester,
  body: string,
):
  | {
      model: string;
      deadlineSeconds: number;
      milestone: string | undefined;
      requests: BatchRequest[];
      journal: RunJournalEntry[];
    }
  | Refusal {
  let submit: SubmitBody;
  try {
    submit = JSON.parse(body);
  } catch {
    return invalidInput(requester, 'Request body is not valid JSON');
  }
  if (!submit || typeof submit !== 'object' || Array.isArray(submit)) {
    return invalidInput(requester, 'Request body must be a JSON object');
  }
  let { model, deadlineSeconds, milestone, requests, journal } = submit;
  if (!Array.isArray(journal) || !journal.every(isRunJournalEntry)) {
    return invalidInput(
      requester,
      "A batch must carry the run's journal, a list of entries each with a method and its arguments",
    );
  }
  if (runJournalChars(journal) > MAX_RUN_JOURNAL_CHARS) {
    return unprocessable(
      requester,
      `The run's journal holds more than ${MAX_RUN_JOURNAL_CHARS} characters`,
    );
  }
  if (typeof model !== 'string' || model.length === 0) {
    return invalidInput(requester, 'A batch must name its model');
  }
  if (
    typeof deadlineSeconds !== 'number' ||
    !Number.isInteger(deadlineSeconds) ||
    deadlineSeconds < 1 ||
    deadlineSeconds > MAX_AI_BATCH_DEADLINE_SECONDS
  ) {
    return invalidInput(
      requester,
      `deadlineSeconds must be a whole number of seconds from 1 to ${MAX_AI_BATCH_DEADLINE_SECONDS} (24 hours)`,
    );
  }
  if (
    milestone !== undefined &&
    (typeof milestone !== 'string' ||
      !milestone.trim() ||
      milestone.length > RUN_MILESTONE_MAX_NAME_CHARS)
  ) {
    return invalidInput(
      requester,
      `milestone must be a name of 1 to ${RUN_MILESTONE_MAX_NAME_CHARS} characters`,
    );
  }
  if (!Array.isArray(requests) || requests.length === 0) {
    return invalidInput(
      requester,
      'A batch must hold a non-empty list of requests',
    );
  }
  let customIds = new Set<string>();
  let read: BatchRequest[] = [];
  for (let [index, entry] of requests.entries()) {
    let customId = (entry as { customId?: unknown })?.customId;
    let body = (entry as { body?: unknown })?.body;
    if (typeof customId !== 'string' || customId.length === 0) {
      return invalidInput(
        requester,
        `Request ${index + 1} of the batch must have a customId`,
      );
    }
    if (customIds.has(customId)) {
      return invalidInput(
        requester,
        `Request ${index + 1} of the batch repeats the customId ${customId}`,
      );
    }
    customIds.add(customId);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return invalidInput(
        requester,
        `Request ${index + 1} of the batch must have a body that is a JSON object`,
      );
    }
    let requestBody = body as Record<string, unknown>;
    if (requestBody.model !== undefined && requestBody.model !== model) {
      return invalidInput(
        requester,
        `Request ${index + 1} of the batch names the model ${String(requestBody.model)}, but every request in a batch is sent to ${model}`,
      );
    }
    // Each body names the model, so it is priced, and sent, as one request
    // to that model.
    read.push({ customId, body: { ...requestBody, model } });
  }
  // Each request of the batch is an entry of the journal its answer will
  // fill in, and the journal waits on no other.
  let waitingIds = journal
    .filter(
      (entry) =>
        entry.customId !== undefined &&
        entry.value === undefined &&
        entry.error === undefined,
    )
    .map((entry) => entry.customId!);
  if (
    waitingIds.length !== read.length ||
    !read.every(({ customId }) => waitingIds.includes(customId))
  ) {
    return invalidInput(
      requester,
      "The run's journal must wait on each request of the batch, by its customId, and on no other",
    );
  }
  return {
    model,
    deadlineSeconds,
    milestone: typeof milestone === 'string' ? milestone.trim() : undefined,
    requests: read,
    journal,
  };
}

// Sends one call to OpenRouter's Batch API with the platform's OpenRouter
// key, and reads the whole answer. A call that was never sent (no key covers
// the URL, or the outbound guard refused it before sending) is `not-sent`.
// A call that went out and failed before its answer was read is `unknown`:
// OpenRouter may have acted on it. Either way its `outcome` is what the
// caller answers with, once it has settled what the call held: a refusal it
// returns, or a failure it throws (`refuseOrFail`). The caller reports an
// `unknown` one.
type OpenRouterAnswer =
  | { kind: 'answered'; status: number; json: unknown; text: string }
  | { kind: 'not-sent'; outcome: Refusal | ProcedureFailure }
  | { kind: 'unknown'; error: unknown; outcome: Refusal | ProcedureFailure };

async function sendToOpenRouter(
  requester: RunRequester,
  dbAdapter: DBAdapter,
  request: { url: string; method: string; body?: string },
): Promise<OpenRouterAnswer> {
  let answer = await callOpenRouterBatchAPI(dbAdapter, request);
  switch (answer.kind) {
    case 'answered':
      return answer;
    case 'no-key':
      return {
        kind: 'not-sent',
        outcome: new ProcedureFailure(
          503,
          'The realm server has no OpenRouter key for batches',
        ),
      };
    case 'failed': {
      let { error, failure, sent, call } = answer;
      if (failure) {
        log.warn(
          `Batch call stopped by the outbound guard: ${failure.message}${outboundLogContext(error, call)}`,
        );
        let outcome = refusalOrFailure(
          requester,
          failure.status,
          failure.message,
        );
        return sent
          ? { kind: 'unknown', error, outcome }
          : { kind: 'not-sent', outcome };
      }
      // The caller reports it, with what it knows about the call.
      log.error(
        `Error in batch call${outboundLogContext(error, call)}:`,
        error,
      );
      return {
        kind: 'unknown',
        error,
        outcome: new ProcedureFailure(
          500,
          'An error occurred while calling the batch API',
        ),
      };
    }
  }
}

// Closes the record of a batch submit once the handler knows what came of
// it: `drop` when OpenRouter refused it, it never left, or its batch's row is
// written; `reported` when its outcome is unknown and Sentry has the report.
// A record left open is reported by the settle job, which drops it first if
// the batch's row exists, so a failure here costs at most one more report.
async function closeSubmitRecord(
  dbAdapter: DBAdapter,
  runAIReservation: string,
  how: 'drop' | 'reported',
): Promise<void> {
  try {
    if (how === 'drop') {
      await dropAIBatchSubmit(dbAdapter, runAIReservation);
    } else {
      await recordAIBatchSubmitReported(dbAdapter, runAIReservation);
    }
  } catch (error) {
    log.warn(
      `could not close the record of the batch submit holding reservation ${runAIReservation}; the settle job reports it if its batch has no row`,
      error,
    );
  }
}
