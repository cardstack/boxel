// `applyStripeEvent`: a Stripe webhook event, applied to the account it is
// about, as a procedure. The work of `POST /_stripe-webhook`, which only
// Stripe calls, with a signature over the delivery that
// `stripeAuthorization` checked.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import {
  handleStripeEvent,
  type StripeEvent,
} from '@cardstack/billing/stripe-webhook-handlers';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'sendEvent'>;

// The call is about the server, and only Stripe makes it.
export const applyStripeEventDescriptor: ServerDescriptor<'service'> = {
  name: 'applyStripeEvent',
  level: 'write',
  target: 'server',
  posture: { callers: 'service', service: { name: 'stripe' } },
};

export const applyStripeEvent: ServerProcedure<
  StripeEvent,
  undefined,
  'service',
  Reads
> = defineProcedure(applyStripeEventDescriptor, applyStripeEventRun);

async function applyStripeEventRun(
  event: StripeEvent,
  _clearance: ServerClearance<AdmittedRequester<'service'>>,
  { dbAdapter, sendEvent }: Reads,
): Promise<undefined> {
  await handleStripeEvent({ dbAdapter, event, sendMatrixEvent: sendEvent });
  return undefined;
}
