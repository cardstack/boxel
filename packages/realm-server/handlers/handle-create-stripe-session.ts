import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  CreateStripeSessionInput,
  StripeSession,
} from '../realm-procedures/procedures/stripe-session.ts';

// `POST /_stripe-session`: a Stripe page for the caller to pay on. The
// route's codec around `createStripeSession`
// (`realm-procedures/procedures/stripe-session.ts`), which `serve` runs: the
// call names nothing but its caller, its query parameters are handed to the
// work as they came, which checks them, and the page is answered as JSON.
export const createStripeSessionCodec: ServeCodec<
  CreateStripeSessionInput,
  StripeSession,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let params = ctxt.URL.searchParams;
    return {
      returnUrl: params.get('returnUrl'),
      email: params.get('email'),
      plan: params.get('plan'),
      aiTokenAmount: params.get('aiTokenAmount'),
    };
  },
  async encode(ctxt, session) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
