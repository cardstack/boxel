import {
  type DBAdapter,
  logger,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { handlePaymentSucceeded } from './payment-succeeded.ts';
import { handleCheckoutSessionCompleted } from './checkout-session-completed.ts';

import Stripe from 'stripe';
import { handleSubscriptionDeleted } from './subscription-deleted.ts';
import { getUserByStripeId } from '../billing-queries.ts';

const log = logger('stripe-webhook');

export type StripeEvent = {
  id: string;
  type: string;
  data: {
    object: {
      id: string;
      [key: string]: any;
    };
  };
};

export type StripeInvoicePaymentSucceededWebhookEvent = StripeEvent & {
  object: 'event';
  type: 'invoice.payment_succeeded';
  data: {
    object: {
      id: string;
      object: 'invoice';
      amount_paid: number;
      billing_reason:
        | 'subscription_create'
        | 'subscription_cycle'
        | 'subscription_update';
      period_start: number;
      period_end: number;
      subscription: string;
      customer: string;
      lines: {
        data: Array<{
          amount: number;
          description: string;
          type?: string;
          proration?: boolean;
          price: {
            product: string;
          };
          period: {
            start: number;
            end: number;
          };
        }>;
      };
    };
  };
};

export type StripeSubscriptionDeletedWebhookEvent = StripeEvent & {
  object: 'event';
  type: 'customer.subscription.deleted';
  data: {
    object: {
      id: string; // stripe subscription id
      canceled_at: number;
      current_period_end: number;
      current_period_start: number;
      customer: string;
      cancellation_details: {
        comment: string | null;
        feedback: string;
        reason:
          | 'cancellation_requested'
          | 'payment_failure'
          | 'payment_disputed';
      };
    };
  };
};

export type StripeCheckoutSessionCompletedWebhookEvent = StripeEvent & {
  object: 'event';
  type: 'checkout.session.completed';
  data: {
    object: {
      id: string;
      object: 'checkout.session';
      customer: string | null; // string when payment link is for subscribing to the free plan, null when buying extra credits
      customer_details: {
        email: string;
      };
      metadata: {
        credit_reload_amount: string;
        user_id: string;
      };
    };
  };
};

// Make sure Stripe customer portal is configured with the following settings:
// Cancel at end of billing period: CHECKED
// Customers can switch plans: CHECKED
// Prorate subscription changes: CHECKED
// Invoice immediately (when prorating): CHECKED
// When switching to a cheaper subscription -> WAIT UNTIL END OF BILLING PERIOD TO UPDATE

// Whether a webhook delivery is Stripe's: its signature over its body,
// under the webhook secret. Undefined for one that verifies, and otherwise
// the 400 it is refused with. A delivery without a signature, or with one
// that doesn't verify, is the caller's fault, not the server's: it is
// refused as Stripe's own examples refuse it, and nothing is reported to
// Sentry or logged as an error. The body is read from a clone, so the
// request can be read again.
export async function refusedStripeDelivery(
  request: Request,
): Promise<Response | undefined> {
  let signature = request.headers.get('stripe-signature');
  if (!signature) {
    return refuseDelivery('Missing Stripe-Signature header');
  }

  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    throw new Error('STRIPE_WEBHOOK_SECRET is not set');
  }

  try {
    Stripe.webhooks.constructEvent(
      await request.clone().text(),
      signature,
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
      // A wrong STRIPE_WEBHOOK_SECRET refuses every real delivery here too,
      // so the reason is logged: the first line of Stripe's message, which is
      // a fixed string and never contains the secret.
      log.warn(`refused a Stripe webhook: ${error.message.split('\n')[0]}`);
      return refuseDelivery('Invalid Stripe signature');
    }
    throw new Error(`Error verifying webhook signature: ${error}`, {
      cause: error,
    });
  }
  return undefined;
}

// Applies a delivered event whose signature verified
// (`refusedStripeDelivery`). Events of other types are acknowledged and
// ignored.
export async function handleStripeEvent({
  dbAdapter,
  event,
  sendMatrixEvent,
}: {
  dbAdapter: DBAdapter;
  event: StripeEvent;
  sendMatrixEvent: (matrixUserId: string, eventType: string) => Promise<void>;
}): Promise<void> {
  switch (event.type) {
    // These handlers should eventually become jobs which workers will process asynchronously
    case 'invoice.payment_succeeded': {
      await handlePaymentSucceeded(
        dbAdapter,
        event as StripeInvoicePaymentSucceededWebhookEvent,
      );
      sendBillingNotification({
        dbAdapter,
        sendMatrixEvent,
        stripeEvent: event,
      });
      break;
    }
    case 'customer.subscription.deleted': {
      // canceled by the user, or expired due to payment failure, or payment dispute
      await handleSubscriptionDeleted(
        dbAdapter,
        event as StripeSubscriptionDeletedWebhookEvent,
      );
      sendBillingNotification({
        dbAdapter,
        sendMatrixEvent,
        stripeEvent: event,
      });
      break;
    }
    case 'checkout.session.completed': {
      await handleCheckoutSessionCompleted(
        dbAdapter,
        event as StripeCheckoutSessionCompletedWebhookEvent,
      );
      sendBillingNotification({
        dbAdapter,
        sendMatrixEvent,
        stripeEvent: event,
      });
      break;
    }
  }
}

function refuseDelivery(message: string): Response {
  return new Response(JSON.stringify({ errors: [message] }), {
    status: 400,
    headers: { 'content-type': SupportedMimeType.JSONAPI },
  });
}

async function sendBillingNotification({
  dbAdapter,
  sendMatrixEvent,
  stripeEvent,
}: {
  dbAdapter: DBAdapter;
  sendMatrixEvent: (matrixUserId: string, eventType: string) => Promise<void>;
  stripeEvent: StripeEvent;
}) {
  let user = await getUserFromStripeEvent(dbAdapter, stripeEvent);
  await sendMatrixEvent(user.matrixUserId, 'billing-notification');
}

async function getUserFromStripeEvent(
  dbAdapter: DBAdapter,
  event: StripeEvent,
) {
  let user = await getUserByStripeId(dbAdapter, event.data.object.customer);

  if (!user) {
    throw new Error('Failed to get user from stripe event');
  }

  return user;
}
