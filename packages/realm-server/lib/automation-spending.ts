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
  creditHoldOfRunsInFlight,
  creditHoldOfUnsettledAIBatches,
  type BatchCreditHold,
  creditsHeldByRunsInFlight,
  creditsHeldByUnsettledAIBatches,
  holdAutomationRunCredits,
  type CreditHold,
  dbAdapterQuerier,
  type AutomationRun,
  type DBAdapter,
  type Querier,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import type { AutomationRow } from '@cardstack/runtime-common/automations';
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

// An automation run's spending check, the last step of its admission (ADR 029
// §1.5). Under the cost lock of the person the run acts as, in order:
//
// 1. The run's identity's balance. Their balance, less what their other runs
//    in flight and their unsettled batches hold, must be at least the run's
//    minimum balance: the most one run can cost under its caps
//    (`runCostCeiling`, the same per-run cost the switch-on estimate shows),
//    never below the configured floor. The minimum covers the whole run
//    because `spendCredits` charges only what the balance holds. A batch is
//    billed only when it ends, after its run has stopped holding, so until
//    then it holds what it reserved (`creditsHeldByUnsettledAIBatches`). This
//    check comes first, so a refusal for a cap means the balance was enough,
//    and admission can tell the automation is no longer waiting for credits.
// 2. The automation's credit caps. For a run of the automation's own (a
//    run its triggers started, not a Preview or a Run now, which are
//    charged to whoever clicked), what the automation was charged this UTC
//    day and this UTC month, plus what its other runs in flight and its
//    unsettled batches hold, must be under its daily and monthly caps: the
//    lower of the card's and the ones its payer agreed to (the caps
//    snapshot), where a cap left null is no limit. Each cap covers every charge kind
//    that names the automation:
//    its runs' compute, network, indexing and AI, its batches and its
//    storage. A run admitted under a cap can take the automation past it by
//    at most what that run costs.
// 3. The hold. The run's cost ceiling is recorded on its row
//    (`holdAutomationRunCredits`), so the next run's check, under the same
//    lock, counts it. Two runs can't both pass on one run's worth of balance.
//
// The ceiling is priced from the caps snapshot where the automation is
// switched on, and from the run's caps otherwise. It counts the run's AI
// twice when the payer turned on `batchedAI` and the run isn't a Preview,
// which never submits a batch (ADR 030 §1.1, §1.4). It leaves out the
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
      ceilingCaps: ceilingCaps(run, caps, automation),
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
      run,
      hold: async (ceiling) => {
        if (run.attempt !== null) {
          await holdAutomationRunCredits(
            dbAdapter,
            run.id,
            run.attempt,
            ceiling,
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
// afresh. `batchedAI` is whether the card turns on batched AI, which the
// resume also agrees to. Nothing is held, since no run is admitted.
export function buildAdmitPayerSpending({
  dbAdapter,
  pricing = currentPricing,
  now = () => Math.floor(Date.now() / 1000),
}: AutomationSpendingOptions): (args: {
  payer: string;
  automationId: RealmResourceIdentifier;
  caps: AutomationCaps;
  batchedAI?: boolean;
  firstRunAt: number | null;
}) => Promise<AdmissionRefusal | undefined> {
  return async ({ payer, automationId, caps, batchedAI, firstRunAt }) =>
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
        batchedAI: batchedAI === true,
      },
      creditCaps: {
        automationId,
        dailyCredits: caps.dailyCredits,
        monthlyCredits: caps.monthlyCredits,
        firstRunAt,
      },
    });
}

// Ends the waits for credits of one payer's automations that the payer's
// available credits now cover (see `AutomationAdmissionChecks.endCreditWaits`).
// It is the balance step of `buildAdmitSpending`, made once for the payer
// under their cost lock: their balance, less what their runs in flight and
// unsettled batches hold, is spent down by each automation's minimum balance,
// priced from its caps snapshot, in the order given, and `end` is called for
// each that fits. It stops at the first that doesn't, so a later wait never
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
        (await creditsHeldByUnsettledAIBatches(querier, { actsAs: payer }));
      for (let automation of automations) {
        let { seconds, responseBytes, aiCredits, batchedAI } =
          automation.capsSnapshot;
        if (
          typeof seconds !== 'number' ||
          typeof responseBytes !== 'number' ||
          typeof aiCredits !== 'number'
        ) {
          continue;
        }
        let { minimum } = minimumBalance(
          { seconds, responseBytes, aiCredits, batchedAI: batchedAI === true },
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

// One run's cost ceiling under `caps`, and the minimum balance it needs: the
// ceiling, never below the configured floor.
function minimumBalance(
  caps: RunCostCaps,
  prices: Pricing,
): { ceiling: number; minimum: number } {
  let ceiling = Math.ceil(runCostCeiling(caps, prices).totalCredits);
  return {
    ceiling,
    minimum: Math.max(ceiling, prices.values.minimumBalanceFloorCredits),
  };
}

// The check both share, under `actsAs`'s cost lock: the balance, then the
// credit caps when `creditCaps` names them, then `hold`, which is given the
// run's ceiling once both pass. `run`, when there is one, is left out of
// what runs in flight hold. `who` is how a refusal names `actsAs`.
async function spendingRefusal(
  dbAdapter: DBAdapter,
  {
    prices,
    now,
    actsAs,
    who,
    ceilingCaps,
    creditCaps,
    run,
    hold,
  }: {
    prices: Pricing | undefined;
    now: number;
    actsAs: string;
    who: { name: string; possessive: string };
    ceilingCaps: RunCostCaps;
    creditCaps: CreditCaps | undefined;
    run?: AutomationRun;
    hold?: (ceiling: number) => Promise<void>;
  },
): Promise<AdmissionRefusal | undefined> {
  if (!prices) {
    return refuse(
      'pricing-unavailable',
      'This server has no prices, so it admits no automation run',
    );
  }
  let { ceiling, minimum } = minimumBalance(ceilingCaps, prices);
  let user = await getUserByMatrixUserId(dbAdapter, actsAs);
  let querier = dbAdapterQuerier(dbAdapter);

  return await dbAdapter.withUserCostLock(actsAs, async () => {
    let balance = user ? await sumUpAvailableCredits(dbAdapter, user.id) : 0;
    let held =
      (await creditsHeldByRunsInFlight(querier, {
        actsAs,
        excludeRunId: run?.id,
      })) + (await creditsHeldByUnsettledAIBatches(querier, { actsAs }));
    if (balance - held < minimum) {
      // A run's message reaches the run's row and log, which every direct
      // writer of the realm reads, so it never says what the person holds.
      return refuse(
        'insufficient-credits',
        `The credits available to ${who.name}, after ${who.possessive} other automation runs in flight and unsettled AI batches, are below ${run ? "this run's" : "one run's"} minimum balance of ${creditsText(minimum)}`,
      );
    }
    if (creditCaps) {
      let capRefusal = await checkCreditCaps(querier, creditCaps, {
        excludeRunId: run?.id,
        now,
        ceiling,
      });
      if (capRefusal) {
        return capRefusal;
      }
    }
    await hold?.(ceiling);
    return undefined;
  });
}

// The caps one run's cost ceiling is priced from: the payer's caps snapshot
// once the automation is switched on, falling back to the run's caps for a
// cap the snapshot predates; the run's caps when it has no row. A run batches
// AI requests only when the snapshot turned on `batchedAI` (the batch path
// refuses a submit otherwise) and it isn't a Preview (the batch path refuses
// a Preview's submit too).
function ceilingCaps(
  run: AutomationRun,
  caps: AutomationCaps,
  automation: AutomationRow | undefined,
): RunCostCaps {
  let snapshot = automation?.capsSnapshot;
  return {
    seconds: snapshot?.seconds ?? caps.seconds,
    responseBytes: snapshot?.responseBytes ?? caps.responseBytes,
    aiCredits: snapshot?.aiCredits ?? caps.aiCredits,
    batchedAI: !run.dryRun && snapshot?.batchedAI === true,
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
// charges them, and runs waiting for batched AI reserve twice the most their
// batches can cost (`BATCHED_AI_RESERVE_FACTOR`) until Boxel bills the
// batches. A hold that clears turns into a charge, which can itself use up
// the rest of the limit, so the refusal says runs start again then only if
// the charge leaves room.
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
        ? `1 run in flight has reserved ${creditsText(runs.credits, { roundUp: true })}, the most it can cost`
        : `${runs.runs} runs in flight have reserved ${creditsText(runs.credits, { roundUp: true })}, the most they can cost`,
    );
  }
  if (batchesHold) {
    holds.push(
      `${
        batches.runs === 1
          ? '1 run waiting for batched AI has'
          : `${batches.runs} runs waiting for batched AI have`
      } reserved ${creditsText(batches.credits, { roundUp: true })} (a batch reserves twice the most its requests could cost)`,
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
          ? `The ${period.limit} is below what one waiting run’s batches reserve (about ${creditsText(batches.largestRun, { roundUp: true })})`
          : `The ${period.limit} is below what the waiting batches reserve`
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
