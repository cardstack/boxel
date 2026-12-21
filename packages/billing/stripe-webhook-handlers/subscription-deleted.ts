import type { DBAdapter } from '@cardstack/runtime-common';
import { reportError } from '@cardstack/runtime-common';
import type { StripeSubscriptionDeletedWebhookEvent } from './index.ts';
import {
  insertStripeEvent,
  updateSubscription,
  markStripeEventAsProcessed,
  getSubscriptionByStripeSubscriptionId,
  sumUpCreditsLedger,
  addToCreditsLedger,
  getMostRecentSubscriptionCycle,
  getPlanByMonthlyPrice,
} from '../billing-queries.ts';

import { getStripe } from './stripe.ts';

export async function handleSubscriptionDeleted(
  dbAdapter: DBAdapter,
  event: StripeSubscriptionDeletedWebhookEvent,
) {
  // It is configured in Stripe that in case the user cancels the subscription using the customer portal,
  // it will be applied at the end of the billing period, not immediately. This means we can safely expire
  // all the plan allowance credits for the subscription that is being canceled (deleted).

  let expired = await dbAdapter.withTransaction(async (txQuery) => {
    await insertStripeEvent(txQuery, event);

    let subscription = await getSubscriptionByStripeSubscriptionId(
      txQuery,
      event.data.object.id,
    );

    if (!subscription) {
      throw new Error(
        `Cannot delete subscription ${event.data.object.id}: not found`,
      );
    }

    let newStatus =
      event.data.object.cancellation_details.reason === 'cancellation_requested'
        ? 'canceled'
        : 'expired';

    await updateSubscription(txQuery, subscription.id, {
      status: newStatus,
      endedAt: event.data.object.canceled_at,
    });

    let currentSubscriptionCycle = await getMostRecentSubscriptionCycle(
      txQuery,
      subscription.id,
    );

    if (!currentSubscriptionCycle) {
      throw new Error(
        'Should never get here: no current subscription cycle found when renewing',
      );
    }

    let creditsToExpire = await sumUpCreditsLedger(txQuery, {
      creditType: ['plan_allowance', 'plan_allowance_used'],
      subscriptionCycleId: currentSubscriptionCycle.id,
    });

    await addToCreditsLedger(txQuery, {
      userId: subscription.userId,
      creditAmount: -creditsToExpire,
      creditType: 'plan_allowance_expired',
      subscriptionCycleId: currentSubscriptionCycle.id,
    });

    await markStripeEventAsProcessed(txQuery, event.id);
    return newStatus === 'expired';
  });

  // This happens when the payment method fails for a couple of times and then Stripe subscription gets expired.
  // It calls Stripe, so it runs after the commit: a rollback can't undo a
  // subscription Stripe has already created, and Stripe's retry would create
  // another.
  if (expired) {
    await subscribeUserToFreePlan(dbAdapter, event.data.object.customer);
  }
}

async function subscribeUserToFreePlan(
  dbAdapter: DBAdapter,
  stripeCustomerId: string,
) {
  let stripe = getStripe();
  let freePlan = await getPlanByMonthlyPrice(dbAdapter, 0);
  if (!freePlan) {
    throw new Error('Free plan is not found');
  }
  let prices = await stripe.prices.list({
    product: freePlan.stripePlanId,
    active: true,
  });
  if (!prices.data[0]) {
    throw new Error('No price found for free plan');
  }

  try {
    // After this endpoint is called, Stripe will trigger the `invoice.payment_succeeded` event.
    // Our webhook handler will process this event to activate the subscription
    // and grant the user any associated allowances.
    await stripe.subscriptions.create({
      customer: stripeCustomerId,
      items: [
        {
          price: prices.data[0].id,
        },
      ],
      payment_behavior: 'error_if_incomplete',
    });
  } catch (e: any) {
    reportError(e);
    console.error(`Failed to subscribe user back to free plan, error:`, e);
  }
}
