import type { User } from '@cardstack/runtime-common';
import {
  type DBAdapter,
  type Plan,
  type Querier,
  type Subscription,
  type SubscriptionCycle,
  retry,
} from '@cardstack/runtime-common';
import {
  addToCreditsLedger,
  expireRemainingPlanAllowanceInSubscriptionCycle,
  getCurrentActiveSubscription,
  getMostRecentSubscriptionCycle,
  getPlanById,
  getPlanByStripeId,
  getUserByStripeId,
  insertStripeEvent,
  insertSubscription,
  insertSubscriptionCycle,
  markStripeEventAsProcessed,
  sumUpCreditsLedger,
  updateSubscription as updateSubscriptionQuery,
} from '../billing-queries.ts';
import type { StripeInvoicePaymentSucceededWebhookEvent } from './index.ts';
import { ProrationCalculator } from '../proration-calculator.ts';

function getInvoiceSubscriptionPeriod(
  event: StripeInvoicePaymentSucceededWebhookEvent,
  planStripeId: string,
) {
  let lineItem = event.data.object.lines.data.find(
    (line) =>
      line.amount >= 0 &&
      line.type === 'subscription' &&
      line.proration !== true &&
      line.price?.product === planStripeId &&
      line.period?.start &&
      line.period?.end,
  );

  if (lineItem?.period) {
    return {
      periodStart: lineItem.period.start,
      periodEnd: lineItem.period.end,
    };
  }

  throw new Error(
    `Expected subscription period to be present in payment succeeded webhook event (event id: ${event.id}, invoice id: ${event.data.object.id}, subscription id: ${event.data.object.subscription}, plan stripe id: ${planStripeId})`,
  );
}

export async function handlePaymentSucceeded(
  dbAdapter: DBAdapter,
  event: StripeInvoicePaymentSucceededWebhookEvent,
): Promise<void> {
  // We want a transaction so we don't reach an inconsistent DB state if something breaks in the middle of this function
  await dbAdapter.withTransaction(async (txQuery) => {
    await insertStripeEvent(txQuery, event);

    let productId = event.data.object.lines.data.find(
      (line) => line.amount >= 0, // We are only interested in the product of the invoice line where the amount is 0 (free plan) or positive (paid plans). There could be other lines with negative amounts, for example credits (in money) for unused time on previous plans.
    )?.price?.product;

    if (!productId) {
      throw new Error('No valid product found in payment event');
    }

    let plan = await getPlanByStripeId(txQuery, productId);
    if (!plan) {
      throw new Error(`No plan found for product id: ${productId}`);
    }

    let { periodStart, periodEnd } = getInvoiceSubscriptionPeriod(
      event,
      plan.stripePlanId,
    );

    // When user first signs up for a plan, our checkout.session.completed handler takes care of assigning the user a stripe customer id.
    // Stripe customer id is needed so that we can recognize the user when their subscription is renewed, or canceled.
    // The mentioned webhook should be sent before this one, but if there are any network or processing delays,
    // it is not guaranteed that the user will have a stripe customer id until we get to here. That's why we want to retry
    // a couple of times with a delay in between.
    let user = await retry(
      () => getUserByStripeId(txQuery, event.data.object.customer),
      { retries: 5, delayMs: 1000 },
    );

    if (!user) {
      throw new Error(
        `Unrecognized stripe customer id ${event.data.object.customer}`,
      );
    }

    let billingReason:
      | 'subscription_create'
      | 'subscription_cycle'
      | 'subscription_update' = event.data.object.billing_reason;

    if (billingReason === 'subscription_create') {
      await createSubscription(txQuery, {
        user,
        plan,
        creditAllowance: plan.creditsIncluded,
        periodStart,
        periodEnd,
        event,
      });
    } else if (billingReason === 'subscription_cycle') {
      await createSubscriptionCycle(
        txQuery,
        user,
        plan,
        periodStart,
        periodEnd,
      );
    } else if (billingReason === 'subscription_update') {
      await updateSubscription(txQuery, user, plan, event);
    }

    await markStripeEventAsProcessed(txQuery, event.id);
  });
}

async function createSubscription(
  txQuery: Querier,
  {
    user,
    plan,
    creditAllowance,
    periodStart,
    periodEnd,
    event,
  }: {
    user: User;
    plan: Plan;
    creditAllowance: number;
    periodStart: number;
    periodEnd: number;
    event: StripeInvoicePaymentSucceededWebhookEvent;
  },
) {
  let subscription = await insertSubscription(txQuery, {
    user_id: user.id,
    plan_id: plan.id,
    started_at: periodStart,
    status: 'active',
    stripe_subscription_id: event.data.object.subscription,
  });

  let subscriptionCycle = await insertSubscriptionCycle(txQuery, {
    subscriptionId: subscription.id,
    periodStart,
    periodEnd,
  });

  await addToCreditsLedger(txQuery, {
    userId: user.id,
    creditAmount: creditAllowance,
    creditType: 'plan_allowance',
    subscriptionCycleId: subscriptionCycle.id,
  });
}

async function updateSubscription(
  txQuery: Querier,
  user: User,
  plan: Plan,
  event: StripeInvoicePaymentSucceededWebhookEvent,
) {
  let existingActiveSubscription = await getCurrentActiveSubscription(
    txQuery,
    user.id,
  );

  if (!existingActiveSubscription) {
    throw new Error(
      'This should never happen: no active subscription found when updating a subscription',
    );
  }

  let currentCycle = await getMostRecentSubscriptionCycle(
    txQuery,
    existingActiveSubscription.id,
  );
  if (!currentCycle) {
    throw new Error(
      'This should never happen: no current subscription cycle for active subscription',
    );
  }

  let currentPlan = await getPlanById(
    txQuery,
    existingActiveSubscription.planId,
  );
  let newPlan = plan;

  if (!currentPlan) {
    throw new Error(
      'This should never happen: current plan not found when trying to update subscription',
    );
  }

  let isDowngrade = currentPlan.monthlyPrice > newPlan.monthlyPrice;

  if (isDowngrade) {
    await handlePlanDowngrade(txQuery, {
      user,
      currentCycle,
      newPlan,
      existingActiveSubscription,
      event,
    });
  } else {
    await handlePlanUpgrade(txQuery, {
      user,
      currentPlan,
      currentCycle,
      newPlan,
      existingActiveSubscription,
      event,
    });
  }
}

async function createSubscriptionCycle(
  txQuery: Querier,
  user: { id: string },
  plan: Plan,
  periodStart: number,
  periodEnd: number,
) {
  let currentActiveSubscription = await getCurrentActiveSubscription(
    txQuery,
    user.id,
  );

  if (!currentActiveSubscription) {
    throw new Error(
      'Should never get here: no active subscription found when renewing',
    );
  }

  let currentSubscriptionCycle = await getMostRecentSubscriptionCycle(
    txQuery,
    currentActiveSubscription.id,
  );

  if (!currentSubscriptionCycle) {
    throw new Error(
      'Should never get here: no current subscription cycle found when renewing',
    );
  }

  await expireRemainingPlanAllowanceInSubscriptionCycle(
    txQuery,
    user.id,
    currentSubscriptionCycle.id,
  );

  let newSubscriptionCycle = await insertSubscriptionCycle(txQuery, {
    subscriptionId: currentActiveSubscription.id,
    periodStart,
    periodEnd,
  });

  await addToCreditsLedger(txQuery, {
    userId: user.id,
    creditAmount: plan.creditsIncluded,
    creditType: 'plan_allowance',
    subscriptionCycleId: newSubscriptionCycle.id,
  });
}

// When users downgrade their plan, Stripe will apply that change at the end of the current billing period (because we configured it that way in the customer portal settings)
// This means we don't have to prorate the change, we can just create a new subscription with the new plan's allowance
async function handlePlanDowngrade(
  txQuery: Querier,
  {
    user,
    currentCycle,
    newPlan,
    existingActiveSubscription,
    event,
  }: {
    user: User;
    currentCycle: SubscriptionCycle;
    newPlan: Plan;
    existingActiveSubscription: Subscription;
    event: StripeInvoicePaymentSucceededWebhookEvent;
  },
) {
  let newPeriodStart = event.data.object.period_start;
  let newPeriodEnd = event.data.object.period_end;

  await expireRemainingPlanAllowanceInSubscriptionCycle(
    txQuery,
    user.id,
    currentCycle.id,
  );

  await updateSubscriptionQuery(txQuery, existingActiveSubscription.id, {
    status: 'ended_due_to_plan_change',
    endedAt: newPeriodStart,
  });

  await createSubscription(txQuery, {
    user,
    plan: newPlan,
    creditAllowance: newPlan.creditsIncluded,
    periodStart: newPeriodStart,
    periodEnd: newPeriodEnd,
    event,
  });
}

async function handlePlanUpgrade(
  txQuery: Querier,
  {
    user,
    currentPlan,
    currentCycle,
    newPlan,
    existingActiveSubscription,
    event,
  }: {
    user: User;
    currentPlan: Plan;
    currentCycle: SubscriptionCycle;
    newPlan: Plan;
    existingActiveSubscription: Subscription;
    event: StripeInvoicePaymentSucceededWebhookEvent;
  },
) {
  let currentAllowance = await sumUpCreditsLedger(txQuery, {
    creditType: ['plan_allowance', 'plan_allowance_used'],
    subscriptionCycleId: currentCycle.id,
  });

  let proration = ProrationCalculator.calculateUpgradeProration({
    currentPlan,
    newPlan,
    invoiceLines: event.data.object.lines.data,
    currentAllowance,
  });

  await expireRemainingPlanAllowanceInSubscriptionCycle(
    txQuery,
    user.id,
    currentCycle.id,
  );

  await updateSubscriptionQuery(txQuery, existingActiveSubscription.id, {
    status: 'ended_due_to_plan_change',
    endedAt: proration.periodStart,
  });

  await createSubscription(txQuery, {
    user,
    plan: newPlan,
    creditAllowance: proration.creditsToAdd,
    periodStart: proration.periodStart,
    periodEnd: proration.periodEnd,
    event,
  });
}
