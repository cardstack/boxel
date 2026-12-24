// `createStripeSession`: a Stripe page for the caller to pay on, as a
// procedure. The work of `POST /_stripe-session`, whose adapter
// (`handlers/handle-create-stripe-session.ts`) and any caller in the process
// run it alike.
//
// With a plan, the page is a checkout for a subscription to it, or, for a
// caller who already has an active subscription, Stripe's customer portal to
// manage it. Without one, it is a checkout for a one-time purchase of AI
// credits. A caller with no Stripe customer yet gets one, recorded on their
// account, with the email they have or the one the call names.
//
// The procedure admits nobody itself: the realm server's Clear does, as the
// descriptor below asks (`clear.ts`). The route isn't in the Boxel API's
// route map, so an OAuth token is refused before Clear.

import {
  asExpressions,
  EXTRA_TOKENS_PRICING,
  param,
  query,
  update,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { getStripe } from '@cardstack/billing/stripe-webhook-handlers/stripe';
import {
  getPlanByName,
  getUserByMatrixUserId,
} from '@cardstack/billing/billing-queries';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { invalidInput, notFound } from '../work-refusals.ts';

// The query parameters as the call sent them, each checked by the work in
// the order the route checks them: where Stripe returns the caller to, the
// email for a new Stripe customer, and either a plan's name or how many AI
// credits to buy.
export interface CreateStripeSessionInput {
  returnUrl: string | null;
  email: string | null;
  plan: string | null;
  aiTokenAmount: string | null;
}

// The page to send the caller to: a checkout, or the customer portal for a
// caller who already subscribes, with a sentence saying so.
export type StripeSession =
  | { url: string | null; sessionId: string; type: 'checkout' }
  | { url: string; type: 'portal'; message: string };

export const createStripeSessionDescriptor = {
  name: 'createStripeSession',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

// A caller with no account is refused `not-found`, and a parameter that is
// missing or names no plan or price `invalid-input`. Anything Stripe or the
// database refuses or fails at is refused `invalid-input` too, naming what
// went wrong, which the route has always answered as a bad request.
export const createStripeSession: ServerProcedure<
  CreateStripeSessionInput,
  StripeSession,
  'user',
  Reads
> = defineProcedure(createStripeSessionDescriptor, createStripeSessionRun);

async function createStripeSessionRun(
  input: CreateStripeSessionInput,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter }: Reads,
): Promise<StripeSession | Refusal> {
  let { requester } = clearance;
  try {
    let user = await getUserByMatrixUserId(dbAdapter, requester.bearer);
    if (!user) {
      return notFound(requester, 'user is not found');
    }

    const stripe = getStripe();

    if (!input.returnUrl) {
      return invalidInput(requester, 'returnUrl parameter is required');
    }
    let returnUrl = decodeURIComponent(input.returnUrl);

    let stripeCustomerEmail = user.stripeCustomerEmail || input.email;
    if (!stripeCustomerEmail) {
      return invalidInput(requester, 'email parameter is required');
    }

    // A caller with a Stripe customer pays as it; anyone else gets one.
    let stripeCustomerId = user.stripeCustomerId;
    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: stripeCustomerEmail,
      });
      stripeCustomerId = customer.id;

      let { valueExpressions, nameExpressions } = asExpressions({
        stripe_customer_id: stripeCustomerId,
        stripe_customer_email: customer.email,
      });
      await query(dbAdapter, [
        ...update('users', nameExpressions, valueExpressions),
        ` WHERE id = `,
        param(user.id),
      ]);
    }

    let planName = input.plan;
    if (planName) {
      const plan = await getPlanByName(dbAdapter, planName);
      if (!plan) {
        return invalidInput(requester, `Invalid plan name: ${planName}`);
      }

      const subscriptions = await stripe.subscriptions.list({
        customer: stripeCustomerId,
        status: 'active',
        limit: 1,
      });

      if (subscriptions.data.length > 0) {
        const portalSession = await stripe.billingPortal.sessions.create({
          customer: stripeCustomerId,
          return_url: returnUrl,
        });
        return {
          url: portalSession.url,
          type: 'portal',
          message:
            'You already have an active subscription. Redirecting to manage your subscription...',
        };
      }

      // The checkout charges the product's default price.
      const product = await stripe.products.retrieve(plan.stripePlanId);

      const session = await stripe.checkout.sessions.create({
        customer: stripeCustomerId,
        line_items: [
          {
            price: product.default_price as string,
            quantity: 1,
          },
        ],
        mode: 'subscription',
        success_url: returnUrl,
        cancel_url: returnUrl,
        payment_method_data: {
          allow_redisplay: 'always', // This is the important part - this is why we use a checkout session instead of payment links (to reuse payment methods previously used so that users don't have to re-enter their payment method)
        },
        metadata: {
          plan_name: planName,
          plan_id: plan.id,
          user_id: user.id,
        },
      });
      return { url: session.url, sessionId: session.id, type: 'checkout' };
    }

    let aiTokenAmount = input.aiTokenAmount;
    if (!aiTokenAmount) {
      return invalidInput(
        requester,
        'Either aiTokenAmount or plan parameter is required',
      );
    }

    let priceInUsd = EXTRA_TOKENS_PRICING[parseInt(aiTokenAmount)];
    if (!priceInUsd) {
      return invalidInput(
        requester,
        `invalid aiTokenAmount. Valid values are: ${Object.keys(EXTRA_TOKENS_PRICING).join(', ')}`,
      );
    }

    const session = await stripe.checkout.sessions.create({
      customer: stripeCustomerId,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: `${Number(aiTokenAmount).toLocaleString('en-US')} AI credits`,
            },
            unit_amount: priceInUsd * 100,
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      success_url: returnUrl,
      cancel_url: returnUrl,
      payment_intent_data: {
        setup_future_usage: 'off_session',
      },
      payment_method_data: {
        allow_redisplay: 'always', // This is the important part - this is why we use a checkout session instead of payment links (to reuse payment methods previously used so that users don't have to re-enter their payment method)
      },
      metadata: {
        credit_reload_amount: aiTokenAmount,
        user_id: user.id,
      },
    });
    return { url: session.url, sessionId: session.id, type: 'checkout' };
  } catch (error: any) {
    return invalidInput(
      requester,
      `Failed to create Stripe session: ${error.message}`,
    );
  }
}
