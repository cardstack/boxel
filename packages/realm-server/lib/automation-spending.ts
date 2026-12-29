import {
  getUserByMatrixUserId,
  sumUpAvailableCredits,
} from '@cardstack/billing/billing-queries';
import type { AutomationCaps } from '@cardstack/runtime-common/automation-declaration';
import type {
  AdmissionRefusal,
  AutomationAdmissionChecks,
  SpendingRefusalReason,
} from '@cardstack/runtime-common/automation-admission';
import {
  finishAutomationRun,
  getAutomationRun,
  type ReportAutomationChange,
  type ReportRunChange,
  reserveAutomationRunAICredits,
  type AutomationRunAIReservation,
  creditHoldOfRunsInFlight,
  creditHoldOfUnsettledAIBatches,
  type BatchCreditHold,
  creditsHeldByRunsInFlight,
  runAICreditsCommitted,
  creditsHeldByUnsettledAIBatches,
  creditsHeldByUnchargedFileTraffic,
  holdAutomationRunCredits,
  type CreditHold,
  dbAdapterQuerier,
  type AutomationRun,
  type DBAdapter,
  type Querier,
  type RealmResourceIdentifier,
  logger,
  param,
  query,
  type Expression,
} from '@cardstack/runtime-common';
import {
  setAutomationWaitingForCredits,
  type AutomationRow,
} from '@cardstack/runtime-common/automations';
import { MANUAL_RUN_TRIGGER } from '@cardstack/runtime-common/automation-declaration';
import { lowerCreditCap } from '@cardstack/runtime-common/automation-run-limits';
import {
  automationCreditsSince,
  boxelCreditsText,
  creditsText,
  utcDayStart,
  utcMonthStart,
} from '@cardstack/runtime-common/automation-spend';
import { runCostCeiling, type RunCostCaps } from './automation-estimate.ts';
import { currentPricing, type Pricing } from './pricing.ts';

const log = logger('automation-spending');

// An automation run's spending check, the last step of its admission (ADR 029
// §1.5). Under the cost lock of the person the run acts as, in order:
//
// 1. The run's identity's balance. Their balance, less what their other runs
//    in flight, their unsettled batches and their uncharged file traffic
//    hold, must be at least the run's minimum balance: the most its compute
//    and network can cost under its caps, plus a pessimistic estimate of its
//    AI from the automation's past runs (`aiHoldEstimate`), never below the
//    configured floor. The AI
//    spending cap is a limit, not what runs spend, so it isn't held
//    (ADR 067 §1.2). An AI request or batch that takes what the run has
//    spent and reserved past its estimate, 0 with no history, checks the
//    balance under the same lock when it reserves
//    (`reserveRunAICreditsWithinBalance`), and the run's hold grows by the
//    part past it. A later pass holds at least what the run has already
//    spent and reserved. A batch is billed only when it ends, after its run
//    has stopped holding, so until then it holds what it reserved
//    (`creditsHeldByUnsettledAIBatches`).
//    This check comes first, so a refusal for a cap means the balance was
//    enough, and admission can tell the automation is no longer waiting for
//    credits.
// 2. The automation's credit caps. For a run of the automation's own (a
//    run its triggers started, not a Preview or a Run now, which are
//    charged to whoever clicked), what the automation was charged this UTC
//    day and this UTC month, plus what its other runs in flight and its
//    unsettled batches hold, must be under its daily and monthly caps: the
//    lower of the card's and the ones its payer agreed to (the caps
//    snapshot), where a cap left null is no limit. Each cap covers every charge kind
//    that names the automation:
//    its runs' compute, network, indexing and AI, its batches, its storage
//    and its own runs' file traffic. A run admitted under a cap can take the
//    automation past it by at most what that run costs.
// 3. The hold. The run's ceiling, its AI estimate included, is recorded on
//    its row (`holdAutomationRunCredits`), so the next run's check, under the
//    same lock, counts it. Two runs can't both pass on one run's worth of
//    balance.
//
// The ceiling is priced from the caps snapshot where the automation is
// switched on, and from the run's caps otherwise. It leaves out the
// indexing a run's writes cause, as ADR 029 §1.5 requires.
//
// A resume asks the same of the person it would make the payer
// (`buildAdmitPayerSpending`), with the caps they would agree to and no run
// to hold against, so an automation never goes active under a payer whose
// first run this check would refuse.

export interface AutomationSpendingOptions {
  dbAdapter: DBAdapter;
  // Read on each check, so a process whose pricing check failed admits no
  // run (ADR 029 §1.3).
  pricing?: () => Pricing | undefined;
  // Unix seconds; the day and month a cap counts are the UTC ones this falls
  // in. The current time when absent.
  now?: () => number;
}

export function buildAdmitSpending({
  dbAdapter,
  pricing = currentPricing,
  now = () => Math.floor(Date.now() / 1000),
}: AutomationSpendingOptions): NonNullable<
  AutomationAdmissionChecks['admitSpending']
> {
  return async ({ run, automation, caps, kind }) =>
    await spendingRefusal(dbAdapter, {
      prices: pricing(),
      now: now(),
      actsAs: run.actsAs,
      // A run's refusal reaches the run's row and log, which every direct
      // writer of the realm reads, so the refusal names no one (ADR 011
      // §1.2).
      who: { name: 'the person the run acts as', possessive: "that person's" },
      ceilingCaps: ceilingCaps(caps, automation),
      // A scheduled run is held to the lower of each credit cap the card
      // sets and the one its payer agreed to, so a lowered cap holds at
      // once, and the cap enforced is never above the ceiling an automation
      // approval compares with the card's.
      creditCaps:
        kind !== 'manual' && automation
          ? {
              automationId: run.automationId,
              dailyCredits: lowerCreditCap(
                caps.dailyCredits,
                automation.capsSnapshot.dailyCredits,
              ),
              monthlyCredits: lowerCreditCap(
                caps.monthlyCredits,
                automation.capsSnapshot.monthlyCredits,
              ),
            }
          : undefined,
      automationId: run.automationId,
      run,
      hold: async (ceiling, aiHold) => {
        if (run.attempt !== null) {
          await holdAutomationRunCredits(
            dbAdapter,
            run.id,
            run.attempt,
            ceiling,
            aiHold ?? 0,
          );
        }
      },
    });
}

// The spending check a resume makes for the person it would make the
// automation's payer: their balance against one run's minimum balance at the
// caps the card sets, which they would agree to, and what the automation was
// charged this UTC day and month against those caps' daily and monthly
// credits. A cap is held to only when the automation's first run after the
// resume (`firstRunAt`, unix seconds, null when nothing would run) falls in
// the day or month it counts, since a run in a later one starts that cap
// afresh. Nothing is held, since no run is admitted.
export function buildAdmitPayerSpending({
  dbAdapter,
  pricing = currentPricing,
  now = () => Math.floor(Date.now() / 1000),
}: AutomationSpendingOptions): (args: {
  payer: string;
  automationId: RealmResourceIdentifier;
  caps: AutomationCaps;
  firstRunAt: number | null;
}) => Promise<AdmissionRefusal | undefined> {
  return async ({ payer, automationId, caps, firstRunAt }) =>
    await spendingRefusal(dbAdapter, {
      prices: pricing(),
      now: now(),
      actsAs: payer,
      // A resume's refusal goes only to the person resuming, who would be
      // the payer.
      who: { name: payer, possessive: `${payer}'s` },
      ceilingCaps: {
        seconds: caps.seconds,
        responseBytes: caps.responseBytes,
        aiCredits: caps.aiCredits,
      },
      creditCaps: {
        automationId,
        dailyCredits: caps.dailyCredits,
        monthlyCredits: caps.monthlyCredits,
        firstRunAt,
      },
      automationId,
    });
}

// Ends the waits for credits of one payer's automations that the payer's
// available credits now cover (see `AutomationAdmissionChecks.endCreditWaits`).
// It is the balance step of `buildAdmitSpending`, made once for the payer
// under their cost lock: their balance, less what their runs in flight,
// unsettled batches and uncharged file traffic hold, is spent down by each
// automation's minimum balance, priced from its caps snapshot, in the order
// given, and `end` is called for each that fits. It stops at the first that doesn't, so a later wait never
// ends ahead of an earlier one. An automation whose snapshot predates a cap
// the minimum is priced from is skipped and left to its next run's admission.
// Credit caps aren't checked: admission ends a wait on a cap's refusal too,
// since that refusal means the balance was enough.
export function buildEndCreditWaits({
  dbAdapter,
  pricing = currentPricing,
}: AutomationSpendingOptions): NonNullable<
  AutomationAdmissionChecks['endCreditWaits']
> {
  return async (payer, automations, end) => {
    let prices = pricing();
    let user = await getUserByMatrixUserId(dbAdapter, payer);
    if (!prices || !user) {
      return;
    }
    let querier = dbAdapterQuerier(dbAdapter);
    await dbAdapter.withUserCostLock(payer, async () => {
      let available =
        (await sumUpAvailableCredits(dbAdapter, user.id)) -
        (await creditsHeldByRunsInFlight(querier, { actsAs: payer })) -
        (await creditsHeldByUnsettledAIBatches(querier, { actsAs: payer })) -
        (await creditsHeldByUnchargedFileTraffic(querier, payer));
      for (let automation of automations) {
        let { seconds, responseBytes, aiCredits } = automation.capsSnapshot;
        if (
          typeof seconds !== 'number' ||
          typeof responseBytes !== 'number' ||
          typeof aiCredits !== 'number'
        ) {
          continue;
        }
        let aiHold = await aiHoldEstimate(
          querier,
          automation.automationId,
          aiCredits,
        );
        let { minimum } = minimumBalance(
          { seconds, responseBytes },
          aiHold,
          prices,
        );
        if (available < minimum) {
          return;
        }
        if (await end(automation)) {
          available -= minimum;
        }
      }
    });
  };
}

// What a run holds when it is admitted under `caps`, and the minimum balance
// it needs: the most its compute and network can cost, plus `aiHold`, the
// estimate of its AI from its automation's past runs (`aiHoldEstimate`),
// never below the configured floor. With no estimate, its AI is held as it
// reserves it (ADR 067 §1.2).
function minimumBalance(
  caps: Omit<RunCostCaps, 'aiCredits'>,
  aiHold: number | null,
  prices: Pricing,
): { ceiling: number; minimum: number } {
  let ceiling = Math.ceil(
    runCostCeiling({ ...caps, aiCredits: aiHold ?? 0 }, prices).totalCredits,
  );
  return {
    ceiling,
    minimum: Math.max(ceiling, prices.values.minimumBalanceFloorCredits),
  };
}

// The check both share, under `actsAs`'s cost lock: the balance, then the
// credit caps when `creditCaps` names them, then `hold`, which is given what
// the run holds and the estimate of its AI in that once both pass. `run`,
// when there is one, is left out of what runs in flight hold, and, for the
// credit caps, of what unsettled batches hold (ADR 067 §1.3). `who` is how a
// refusal names `actsAs`.
async function spendingRefusal(
  dbAdapter: DBAdapter,
  {
    prices,
    now,
    actsAs,
    who,
    ceilingCaps,
    creditCaps,
    automationId,
    run,
    hold,
  }: {
    prices: Pricing | undefined;
    now: number;
    actsAs: string;
    who: { name: string; possessive: string };
    ceilingCaps: RunCostCaps;
    creditCaps: CreditCaps | undefined;
    automationId: RealmResourceIdentifier;
    run?: AutomationRun;
    hold?: (ceiling: number, aiHold: number | null) => Promise<void>;
  },
): Promise<AdmissionRefusal | undefined> {
  if (!prices) {
    return refuse(
      'pricing-unavailable',
      'This server has no prices, so it admits no automation run',
    );
  }
  let querier = dbAdapterQuerier(dbAdapter);
  let aiHold = await aiHoldEstimate(
    querier,
    automationId,
    ceilingCaps.aiCredits,
  );
  let user = await getUserByMatrixUserId(dbAdapter, actsAs);

  return await dbAdapter.withUserCostLock(actsAs, async () => {
    // A later pass of a run holds at least what the run has already spent
    // and reserved on AI, its batches' reservations included, so its hold
    // covers its own batches and they don't hold beside it. What the ledger
    // has charged the run is already out of the balance, so the pass needs
    // only the rest.
    let passHold = aiHold;
    let charged = 0;
    if (run) {
      let committed = await runAICreditsCommitted(querier, run.id);
      if (committed > (passHold ?? 0)) {
        passHold = Math.ceil(committed);
      }
      charged = await aiCreditsChargedToRun(querier, run.id);
    }
    let { ceiling, minimum } = minimumBalance(ceilingCaps, passHold, prices);
    minimum = Math.max(
      minimum - charged,
      prices.values.minimumBalanceFloorCredits,
    );
    let balance = user ? await sumUpAvailableCredits(dbAdapter, user.id) : 0;
    let held =
      (await creditsHeldByRunsInFlight(querier, {
        actsAs,
        excludeRunId: run?.id,
      })) +
      (await creditsHeldByUnsettledAIBatches(querier, {
        actsAs,
        excludeRunId: run?.id,
      })) +
      (await creditsHeldByUnchargedFileTraffic(querier, actsAs));
    if (balance - held < minimum) {
      // A run's message reaches the run's row and log, which every direct
      // writer of the realm reads, so it never says what the person holds.
      return refuse(
        'insufficient-credits',
        `The credits available to ${who.name}, after ${who.possessive} other automation runs in flight, unsettled AI batches and uncharged file traffic, are below ${run ? "this run's" : "one run's"} minimum balance of ${creditsText(minimum)}`,
      );
    }
    if (creditCaps) {
      let capRefusal = await checkCreditCaps(querier, creditCaps, {
        excludeRunId: run?.id,
        now,
        // What one run is expected to cost, AI included, for the limit a
        // refusal suggests.
        ceiling: Math.ceil(
          runCostCeiling({ ...ceilingCaps, aiCredits: aiHold ?? 0 }, prices)
            .totalCredits,
        ),
      });
      if (capRefusal) {
        return capRefusal;
      }
    }
    await hold?.(ceiling, passHold);
    return undefined;
  });
}

// The caps one run is priced from: the payer's caps snapshot once the
// automation is switched on, falling back to the run's caps for a cap the
// snapshot predates; the run's caps when it has no row.
function ceilingCaps(
  caps: AutomationCaps,
  automation: AutomationRow | undefined,
): RunCostCaps {
  let snapshot = automation?.capsSnapshot;
  return {
    seconds: snapshot?.seconds ?? caps.seconds,
    responseBytes: snapshot?.responseBytes ?? caps.responseBytes,
    aiCredits: snapshot?.aiCredits ?? caps.aiCredits,
  };
}

// An automation's daily and monthly credit caps. `firstRunAt`, when given,
// limits the check to the day or month the run it admits for falls in (see
// `buildAdmitPayerSpending`); a run's own check leaves it out and is held to
// both.
interface CreditCaps {
  automationId: RealmResourceIdentifier;
  dailyCredits: number | null | undefined;
  monthlyCredits: number | null | undefined;
  firstRunAt?: number | null;
}

async function checkCreditCaps(
  querier: Querier,
  { automationId, dailyCredits, monthlyCredits, firstRunAt }: CreditCaps,
  {
    excludeRunId,
    now,
    ceiling,
  }: { excludeRunId: string | undefined; now: number; ceiling: number },
): Promise<AdmissionRefusal | undefined> {
  if (typeof dailyCredits !== 'number' && typeof monthlyCredits !== 'number') {
    return undefined;
  }
  let runs = await creditHoldOfRunsInFlight(querier, {
    automationId,
    excludeRunId,
  });
  let batches = await creditHoldOfUnsettledAIBatches(querier, {
    automationId,
    excludeRunId,
  });
  let caps: [
    SpendingRefusalReason,
    CapPeriod,
    number | null | undefined,
    number,
    number,
  ][] = [
    [
      'daily-credit-cap-reached',
      DAILY_CAP,
      dailyCredits,
      utcDayStart(now),
      utcDayStart(now) + 24 * 60 * 60,
    ],
    [
      'monthly-credit-cap-reached',
      MONTHLY_CAP,
      monthlyCredits,
      utcMonthStart(now),
      nextUTCMonthStart(now),
    ],
  ];
  for (let [reason, period, cap, since, until] of caps) {
    if (typeof cap !== 'number') {
      continue;
    }
    if (
      firstRunAt !== undefined &&
      (firstRunAt === null || firstRunAt >= until)
    ) {
      continue;
    }
    let spent = await automationCreditsSince(querier, automationId, since);
    if (spent + runs.credits + batches.credits >= cap) {
      return refuse(
        reason,
        capRefusalMessage({ period, cap, spent, runs, batches, ceiling }),
      );
    }
  }
  return undefined;
}

// A credit cap's period, in the words its refusal uses. The caps count UTC
// days and months, which the refusal says where it names the next one.
interface CapPeriod {
  limit: string;
  when: string;
  next: string;
}
const DAILY_CAP: CapPeriod = {
  limit: 'daily limit',
  when: 'today',
  next: 'the next UTC day',
};
const MONTHLY_CAP: CapPeriod = {
  limit: 'monthly limit',
  when: 'this month',
  next: 'the next UTC month',
};

// A credit cap's refusal, in plain words for the Automation card's runs list
// and the run's log: the limit, what the automation's runs spent in its
// period, what holds credits against it and why, and what lets runs start
// again. Every figure is whole credits.
//
// Holds are what stop a run while nothing has been spent, so the refusal
// names them: runs in flight reserve the most each can cost until Boxel
// charges them, and runs waiting for batched AI reserve the most their
// batches can cost, plus the most their requests cost at the normal price in
// case a batch misses its deadline, until Boxel bills the batches. A hold
// that clears turns into a charge, which can itself use up the rest of the
// limit, so the refusal says runs start again then only if the charge leaves
// room.
//
// When the batches' reservations alone reach the limit, waiting for the next
// day or month doesn't help, since a batch holds across them, so the refusal
// says the limit is below what the batches reserve and suggests a limit that
// fits what was spent, what is held, and one more run (`ceiling`, the most
// one run can cost). A limit of 0 lets no run start, so its refusal says only
// that.
function capRefusalMessage({
  period,
  cap,
  spent,
  runs,
  batches,
  ceiling,
}: {
  period: CapPeriod;
  cap: number;
  spent: number;
  runs: CreditHold;
  batches: BatchCreditHold;
  ceiling: number;
}): string {
  let raise = `A realm administrator should raise the limit in this automation and then resume the automation.`;
  if (cap <= 0) {
    return `This automation’s ${period.limit} is 0 Boxel credits, so no run starts. ${raise}`;
  }
  let sentences = [
    `This automation will reach its ${period.limit} of ${boxelCreditsText(cap)}.`,
  ];
  let runsHold = runs.runs > 0 && runs.credits > 0;
  let batchesHold = batches.runs > 0 && batches.credits > 0;
  let holds: string[] = [];
  if (runsHold) {
    holds.push(
      runs.runs === 1
        ? `1 run in flight holds ${creditsText(runs.credits, { roundUp: true })}, what it is likely to cost`
        : `${runs.runs} runs in flight hold ${creditsText(runs.credits, { roundUp: true })}, what they are likely to cost`,
    );
  }
  if (batchesHold) {
    holds.push(
      `${
        batches.runs === 1
          ? '1 run waiting for batched AI holds'
          : `${batches.runs} runs waiting for batched AI hold`
      } ${creditsText(batches.credits, { roundUp: true })} (what a batch is likely to be billed, from what the automation’s recent batches billed, or the most it could cost before any has been billed)`,
    );
  }
  let spentText =
    Math.round(spent) <= 0
      ? `Its runs have spent no credits yet ${period.when}`
      : `Its runs have spent ${creditsText(spent)} ${period.when}`;
  sentences.push(
    holds.length > 0
      ? `${spentText}, but ${holds.join(', and ')}.`
      : `${spentText}.`,
  );
  if (batchesHold && batches.credits >= cap) {
    // Rounded up to a hundred credits: a limit to type in, not an exact sum.
    let fits =
      Math.ceil((spent + runs.credits + batches.credits + ceiling) / 100) * 100;
    sentences.push(
      `${
        batches.largestRun >= cap
          ? `The ${period.limit} is below what one waiting run’s batches hold (about ${creditsText(batches.largestRun, { roundUp: true })})`
          : `The ${period.limit} is below what the waiting batches hold`
      }, so no run starts until the batches settle. A ${period.limit} of about ${creditsText(fits)} would probably fit better. ${raise}`,
    );
  } else if (spent >= cap || (!runsHold && !batchesHold)) {
    // What was spent clears only in a new period.
    sentences.push(
      `Runs start again once ${period.next} begins, or once a realm administrator raises the limit in this automation and then resumes the automation.`,
    );
  } else {
    // A hold clears into a charge, which may leave no room either.
    let one = runsHold && !batchesHold && runs.runs === 1;
    let clears =
      runsHold && batchesHold
        ? `Boxel charges ${runs.runs === 1 ? 'that run' : 'those runs'} and the batches settle`
        : runsHold
          ? `Boxel charges ${one ? 'that run' : 'those runs'}`
          : 'the batches settle';
    sentences.push(
      `Runs start again once ${clears}, if what ${one ? 'it costs' : 'they cost'} leaves room under the limit, or else once ${period.next} begins. A realm administrator can also raise the limit in this automation and then resume the automation.`,
    );
  }
  return sentences.join(' ');
}

// Unix seconds: the start of the UTC month after the one `now` falls in.
function nextUTCMonthStart(now: number): number {
  let date = new Date(now * 1000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
}

function refuse(
  reason: SpendingRefusalReason,
  message: string,
): AdmissionRefusal {
  return { reason, message };
}

// Reserves `credits` on the run's AI spending cap
// (`reserveAutomationRunAICredits`). A run's admission held an estimate of its
// AI (`aiHoldCredits`, 0 with no history). A reservation that takes what the
// run has spent and reserved past that estimate first checks, under the cost
// lock of the person it acts as, that their balance covers the part past it:
// their balance, less what their runs in flight (this run's spending and
// reservations past its estimate included), their unsettled batches and their
// uncharged file traffic hold, must be at least that part. The reservation
// then adds to the run's hold, so two can't both pass on one request's worth
// of balance, and a run that
// spends far past its estimate, such as a script stuck in a loop or a batch
// far larger than its history, stops at the balance rather than at its cap.
// The run is read under the lock, so requests reserved together can't each
// pass as fitting the estimate. A run admitted without a hold (no spending
// check made, as with no pricing) or before runs recorded an estimate
// reserves on its cap alone.
export async function reserveRunAICreditsWithinBalance(
  dbAdapter: DBAdapter,
  {
    runId,
    credits,
    cap,
    attempt,
    held = credits,
  }: {
    runId: string;
    credits: number;
    cap: number;
    attempt?: number;
    // What the reservation holds against the balance, no more than
    // `credits`: a batch's estimate of its bill (`aiBatchHoldEstimate`).
    held?: number;
  },
): Promise<
  | AutomationRunAIReservation
  | { kind: 'insufficient-credits'; available: number }
> {
  let reserve = () =>
    reserveAutomationRunAICredits(
      dbAdapter,
      runId,
      credits,
      cap,
      attempt !== undefined ? { attempt } : {},
    );
  let run = await getAutomationRun(dbAdapter, runId);
  if (!run || run.costCeilingCredits === null || run.aiHoldCredits === null) {
    return await reserve();
  }
  let { actsAs } = run;
  let user = await getUserByMatrixUserId(dbAdapter, actsAs);
  let querier = dbAdapterQuerier(dbAdapter);
  return await dbAdapter.withUserCostLock(actsAs, async () => {
    let current = await getAutomationRun(dbAdapter, runId);
    if (!current || current.aiHoldCredits === null) {
      return await reserve();
    }
    let needed = (await runAICreditsCommitted(querier, runId)) + held;
    let pastEstimate = Math.min(held, needed - current.aiHoldCredits);
    if (pastEstimate <= 0) {
      return await reserve();
    }
    let available =
      (user ? await sumUpAvailableCredits(dbAdapter, user.id) : 0) -
      (await creditsHeldByRunsInFlight(querier, { actsAs })) -
      (await creditsHeldByUnsettledAIBatches(querier, { actsAs })) -
      (await creditsHeldByUnchargedFileTraffic(querier, actsAs));
    if (available < pastEstimate) {
      // What the run needed, which later runs' estimate never drops below
      // (`aiHoldEstimate`), so a wait for credits lasts until the balance
      // covers it.
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_needed = GREATEST(COALESCE(ai_credits_needed, 0),',
        param(needed),
        ') WHERE id =',
        param(runId),
      ]);
      return { kind: 'insufficient-credits' as const, available };
    }
    return await reserve();
  });
}

// What the ledger has charged a run for its AI, plain and batched.
async function aiCreditsChargedToRun(
  querier: Querier,
  runId: string,
): Promise<number> {
  let [row] = await querier([
    "SELECT COALESCE(-SUM(credit_amount), 0) AS charged FROM credits_ledger WHERE charge_kind IN ('ai', 'batched_ai') AND run_id =",
    param(runId),
  ] as Expression);
  return Number(row?.charged ?? 0);
}

// Ends a run whose AI request or batch the balance didn't cover
// (`reserveRunAICreditsWithinBalance`), as a call past a cap ends one: a run
// that went on without the AI it asked for would only fail later, or send
// the batch's requests at the normal price. Its reason, `insufficient-credits`,
// counts toward no failure streak. A run of the automation's own (not a
// Preview or a Run now, which are charged to whoever clicked) also moves the
// automation to *waiting for credits*, which ends once the payer's credits
// cover a run again (`endCreditWaits`), as a refusal at admission does.
export async function endRunForCredits(
  dbAdapter: DBAdapter,
  { runId, attempt }: { runId: string; attempt: number },
  message: string,
  {
    reportRunChange,
    reportAutomationChange,
  }: {
    reportRunChange?: ReportRunChange;
    reportAutomationChange?: ReportAutomationChange;
  } = {},
): Promise<void> {
  let ended = await finishAutomationRun(dbAdapter, runId, attempt, {
    state: 'error',
    reason: 'insufficient-credits',
    message,
  });
  if (!ended) {
    return;
  }
  await reportRunChange?.(runId);
  if (ended.trigger !== MANUAL_RUN_TRIGGER) {
    // The run has ended either way, so a failure here is logged and the
    // refusal still says so; the next run's admission moves the automation.
    try {
      await setAutomationWaitingForCredits(
        dbAdapter,
        ended.automationId,
        { payer: ended.actsAs, waiting: true },
        { reportAutomationChange },
      );
    } catch (e: any) {
      log.error(
        `run ${runId}: couldn't move automation ${ended.automationId} to waiting for credits: ${e?.message ?? e}`,
      );
    }
  }
}

// The refusal of an AI request or batch whose reservation the balance
// doesn't cover. It reaches the run's log, which every direct writer of the
// realm reads, so it never says what the person holds.
export function insufficientCreditsForAIMessage(
  what: string,
  credits: number,
  { estimated = false }: { estimated?: boolean } = {},
): string {
  let cost = estimated
    ? `which its automation’s recent batches put at about ${creditsText(credits, { roundUp: true })}`
    : `which could cost up to ${creditsText(credits, { roundUp: true })}`;
  return `The credits available to the person the run acts as, after their automation runs in flight, unsettled AI batches and uncharged file traffic, don’t cover ${what}, ${cost}.`;
}

// How many of an automation's latest finished runs its AI estimate is taken
// from, and how far above the most any of them spent on AI it is set.
export const AI_HOLD_HISTORY_RUNS = 20;
export const AI_HOLD_FACTOR = 2;

// A pessimistic estimate of what one run of the automation will spend on AI,
// held at its admission in place of its AI spending cap (ADR 067 §1.2):
// `AI_HOLD_FACTOR` times the most any of its last `AI_HOLD_HISTORY_RUNS`
// finished runs spent, whoever started them (a Run now or a Preview tells as
// much as a scheduled run), and no more than the cap. A run still waiting on
// a batch isn't read, since what it spent isn't final. A run the balance
// refused AI partway through counts at what it needed, when that is more.
// Null when none of those runs spent or needed anything on AI, so there is
// nothing to estimate from.
//
// The cap is the most a run's AI may cost, not what it costs, so holding it
// held hundreds of times what runs spend. A run can spend more than its
// estimate, up to its cap, as far as the balance covers it
// (`reserveRunAICreditsWithinBalance`).
export async function aiHoldEstimate(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  aiCreditsCap: number,
): Promise<number | null> {
  let [row] = await querier([
    'SELECT MAX(ai_credits_spent) AS largest, MAX(ai_credits_needed) AS needed FROM (SELECT ai_credits_spent, ai_credits_needed FROM automation_runs WHERE automation_id =',
    param(automationId),
    // A run the balance refused counts by its need even while a batch it
    // sent earlier is unsettled, since ending it releases no reservation.
    'AND finished_at IS NOT NULL AND (ai_credits_reserved = 0 OR ai_credits_needed IS NOT NULL)',
    'ORDER BY finished_at DESC LIMIT',
    param(AI_HOLD_HISTORY_RUNS),
    ') recent',
  ] as Expression);
  // A run the balance refused AI partway through needed what it recorded
  // (`ai_credits_needed`), though it spent less. The estimate counts that
  // need as it is, not doubled: it's already what the run asked for.
  let estimate = Math.max(
    Number(row?.largest ?? 0) * AI_HOLD_FACTOR,
    Number(row?.needed ?? 0),
  );
  if (!(estimate > 0)) {
    return null;
  }
  return Math.min(Math.ceil(estimate), Math.ceil(aiCreditsCap));
}
