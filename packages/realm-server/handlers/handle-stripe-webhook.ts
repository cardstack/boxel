import type { StripeEvent } from '@cardstack/billing/stripe-webhook-handlers';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';

// `POST /_stripe-webhook`: the codec `serve` runs `applyStripeEvent` with,
// once `stripeAuthorization` has checked the delivery's signature over its
// body, which is the event. It answers `ok`, as Stripe expects.
export const stripeWebhookCodec: ServeCodec<
  StripeEvent,
  undefined,
  ServiceRequester
> = {
  target: serverTarget,
  input: async (ctxt) =>
    JSON.parse(await (await fetchRequestFromContext(ctxt)).text()),
  encode: (ctxt) => setContextResponse(ctxt, new Response('ok')),
};
