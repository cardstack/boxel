// `GET /_check-boxel-domain-availability?subdomain=…`: the route's adapter
// over the `checkBoxelDomainAvailability` procedure
// (`realm-procedures/procedures/boxel-domains.ts`), served through `serve`.
//
//   → { "available": true, "hostname": "<subdomain>.<site domain>" }
//   → { "available": false, "hostname": "...", "error": "<why it can never be claimed>" }
//   → { "available": false, "hostname": "...", "reason": "<the caller's workspace that holds it>" }

import type Koa from 'koa';
import {
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import {
  answeringFailures,
  callerTarget,
  serve,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { AdmittedRequester } from '../realm-procedures/procedure.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import {
  checkBoxelDomainAvailability,
  type BoxelDomainAvailability,
  type CheckBoxelDomainAvailabilityInput,
} from '../realm-procedures/procedures/boxel-domains.ts';

const codec: ServeCodec<
  CheckBoxelDomainAvailabilityInput,
  BoxelDomainAvailability,
  AdmittedRequester<'user'>
> = {
  target: callerTarget,
  async input(ctxt) {
    return { subdomain: ctxt.query.subdomain as string | undefined };
  },
  async encode(ctxt, availability) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(availability), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      }),
    );
  },
};

export function handleCheckBoxelDomainAvailabilityRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(checkBoxelDomainAvailability, server, codec),
    async (ctxt, error) => {
      console.error('Error checking boxel domain availability:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}
