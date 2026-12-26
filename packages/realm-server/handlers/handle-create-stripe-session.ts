import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  sendResponseForBadRequest,
  setContextResponse,
} from '../middleware/index.ts';
import {
  answeringFailures,
  callerTarget,
  serve,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import {
  createStripeSession,
  type CreateStripeSessionInput,
  type StripeSession,
} from '../realm-procedures/procedures/stripe-session.ts';

// `POST /_stripe-session`: a Stripe page for the caller to pay on. The
// route's codec around `createStripeSession`
// (`realm-procedures/procedures/stripe-session.ts`), which `serve` runs: the
// call names nothing but its caller, its query parameters are handed to the
// work as they came, which checks them, and the page is answered as JSON.
const createStripeSessionCodec: ServeCodec<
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

// The route: what Stripe or the database fails at is answered 400, naming
// what went wrong, as the route has always answered it.
export function handleCreateStripeSessionRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(createStripeSession, server, createStripeSessionCodec),
    async (ctxt, error) => {
      await sendResponseForBadRequest(
        ctxt,
        `Failed to create Stripe session: ${(error as Error).message}`,
      );
    },
  );
}
