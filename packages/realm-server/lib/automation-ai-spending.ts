import {
  CREDITS_PER_USD,
  settleAutomationRunAICredits,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  aiRequestCostCeiling,
  type AIModelPrice,
  type AIRequestCostCeiling,
  type AIRequestCostRefusal,
} from '@cardstack/runtime-common/automation-ai-cost';
import {
  boxelCreditsText,
  creditsText,
} from '@cardstack/runtime-common/automation-spend';
import {
  insufficientCreditsForAIMessage,
  reserveRunAICreditsWithinBalance,
} from './automation-spending.ts';

// A run's AI spending cap, enforced before each AI request is sent
// (ADR 029 §1.5). The server prices the request's worst case (its input and
// its output-token limit at the model's listed price, `aiRequestCostCeiling`)
// and reserves it on the run row against the automation's `aiCredits` cap.
// The reservation counts against the cap until the request's actual cost
// replaces it, so requests in flight at once can't between them pass the cap.
// It is also checked against the balance of the person the run acts as, and
// adds to the run's credit hold (ADR 067 §1.2).
// A batch reserves on the same cap when it is submitted
// (`realm-procedures/procedures/ai-batches.ts`).

// A request that's admitted must be settled exactly once, whatever happens
// to it: with its cost once the AI provider reports it, with 0 when it was
// never sent, or with no cost when the cost can't be learned, which settles
// it at the most it could have cost.

export type AutomationRunAIAdmission =
  | {
      kind: 'admitted';
      // The reservation to settle with `settleAutomationRunAIRequest`, and
      // the credits it holds.
      reservationId: string;
      reservedCredits: number;
      ceiling: AIRequestCostCeiling;
    }
  | {
      kind: 'refused';
      // `over-cap`: the run's AI spending plus this request's worst case
      // would pass the cap. `insufficient-credits`: the balance of the
      // person the run acts as doesn't cover the request's worst case. An `AIRequestCostRefusal`: the request's worst
      // case can't be priced (`aiRequestCostCeiling`). `run-not-running` and
      // `missing-run`: the run can't make requests.
      reason:
        | 'over-cap'
        | 'insufficient-credits'
        | AIRequestCostRefusal
        | 'run-not-running'
        | 'missing-run';
      message: string;
    };

export async function admitAutomationRunAIRequest(
  dbAdapter: DBAdapter,
  {
    runId,
    attempt,
    aiCreditsCap,
    body,
    price,
  }: {
    runId: string;
    // The attempt the request was admitted for. A run a retry has taken over
    // from it refuses the request.
    attempt?: number;
    // The automation's `aiCredits` cap.
    aiCreditsCap: number;
    // The request body as it will be sent.
    body: string;
    price: AIModelPrice;
  },
): Promise<AutomationRunAIAdmission> {
  let priced = aiRequestCostCeiling(body, price);
  if (!priced.ok) {
    return { kind: 'refused', reason: priced.reason, message: priced.message };
  }
  let { ceiling } = priced;
  let credits = ceiling.credits;
  let reservation = await reserveRunAICreditsWithinBalance(dbAdapter, {
    runId,
    credits,
    cap: aiCreditsCap,
    attempt,
  });
  switch (reservation.kind) {
    case 'insufficient-credits':
      return {
        kind: 'refused',
        reason: 'insufficient-credits',
        message: insufficientCreditsForAIMessage('this AI request', credits),
      };
    case 'reserved':
      return {
        kind: 'admitted',
        reservationId: reservation.reservationId,
        reservedCredits: credits,
        ceiling,
      };
    case 'over-cap': {
      let { aiCreditsSpent, aiCreditsReserved } = reservation.run;
      return {
        kind: 'refused',
        reason: 'over-cap',
        message:
          `This run will reach its AI spending limit of ${boxelCreditsText(aiCreditsCap)}. ` +
          `This AI request could cost up to ${creditsText(credits, { roundUp: true })}, ` +
          `which would bring the run’s AI spending to ${creditsText(aiCreditsSpent + aiCreditsReserved + credits, { roundUp: true })}.`,
      };
    }
    case 'not-running':
      return {
        kind: 'refused',
        reason: 'run-not-running',
        message:
          reservation.run.state === 'running'
            ? "Another attempt has taken the run over, so this one can't make AI requests"
            : `The run is ${reservation.run.state}, so it can't make AI requests`,
      };
    case 'missing':
      return {
        kind: 'refused',
        reason: 'missing-run',
        message: 'There is no such run',
      };
  }
}

// Settles an admitted request: releases its reservation and adds what it
// cost, in USD as the AI provider reports it, to the run's AI spending. Pass
// `costInUsd: 0` for a request that was never sent, and leave it undefined
// when the cost can't be learned, which spends the whole reservation. Returns
// false when the reservation was already settled, which changes nothing.
export async function settleAutomationRunAIRequest(
  dbAdapter: DBAdapter,
  {
    runId,
    reservationId,
    costInUsd,
  }: { runId: string; reservationId: string; costInUsd: number | undefined },
): Promise<boolean> {
  return await settleAutomationRunAICredits(
    dbAdapter,
    runId,
    reservationId,
    costInUsd === undefined ? undefined : costInUsd * CREDITS_PER_USD,
  );
}
