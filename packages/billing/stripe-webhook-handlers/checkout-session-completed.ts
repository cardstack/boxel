import type { DBAdapter } from '@cardstack/runtime-common';
import {
  addToCreditsLedger,
  getCurrentActiveSubscription,
  getMostRecentSubscriptionCycle,
  getUserById,
  insertStripeEvent,
  markStripeEventAsProcessed,
  updateUserStripeCustomerEmail,
} from '../billing-queries.ts';
import type { StripeCheckoutSessionCompletedWebhookEvent } from './index.ts';

export async function handleCheckoutSessionCompleted(
  dbAdapter: DBAdapter,
  event: StripeCheckoutSessionCompletedWebhookEvent,
) {
  // Recording the event, granting the credits and marking the event processed
  // commit together, so a delivery that fails partway leaves nothing behind and
  // Stripe's retry of it grants the credits.
  await dbAdapter.withTransaction(async (txQuery) => {
    await insertStripeEvent(txQuery, event);

    let stripeCustomerId = event.data.object.customer;
    let userId = event.data.object.metadata.user_id; // We are adding this in handle-create-stripe-session.ts

    if (!userId) {
      throw new Error(
        'No user id found in checkout session completed event - this should be populated using metadata in the payment link',
      );
    }

    let user = await getUserById(txQuery, userId);

    if (!user) {
      throw new Error(`User not found for id: ${userId}`);
    }

    let stripeCustomerEmail = event.data.object.customer_details?.email;

    let creditReloadAmount =
      'credit_reload_amount' in event.data.object.metadata
        ? parseInt(event.data.object.metadata.credit_reload_amount)
        : null;

    if (creditReloadAmount) {
      let subscriptionCycleId;

      if (stripeCustomerId) {
        await updateUserStripeCustomerEmail(
          txQuery,
          stripeCustomerId,
          stripeCustomerEmail,
        );

        let subscription = await getCurrentActiveSubscription(txQuery, user.id);

        if (subscription) {
          let subscriptionCycle = await getMostRecentSubscriptionCycle(
            txQuery,
            subscription!.id,
          );

          subscriptionCycleId = subscriptionCycle?.id;
        }
      }

      await addToCreditsLedger(txQuery, {
        userId: user.id,
        creditAmount: creditReloadAmount,
        creditType: 'extra_credit',
        subscriptionCycleId: subscriptionCycleId ?? null,
      });
    }

    await markStripeEventAsProcessed(txQuery, event.id);
  });
}
