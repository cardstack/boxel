// `POST /_boxel-claimed-domains`: the route's adapter over the
// `claimBoxelDomain` procedure
// (`realm-procedures/procedures/boxel-domains.ts`), served through `serve`.
// The body is a `claimed-domain` resource naming the hostname and the realm;
// the answer is the claim made, `201`.

import type Koa from 'koa';
import {
  fetchRequestFromContext,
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
  claimBoxelDomain,
  type ClaimBoxelDomainInput,
  type ClaimedBoxelDomain,
} from '../realm-procedures/procedures/boxel-domains.ts';
import { claimedDomainResponse } from './handle-get-boxel-claimed-domain.ts';

const codec: ServeCodec<
  ClaimBoxelDomainInput,
  ClaimedBoxelDomain,
  AdmittedRequester<'user'>
> = {
  target: callerTarget,
  async input(ctxt) {
    let request = await fetchRequestFromContext(ctxt);
    return { body: await request.text() };
  },
  async encode(ctxt, claim) {
    await setContextResponse(ctxt, claimedDomainResponse(claim, 201));
  },
};

export default function handleClaimBoxelDomainRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(claimBoxelDomain, server, codec),
    async (ctxt, error) => {
      console.error('Error claiming domain:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}
