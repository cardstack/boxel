// `DELETE /_boxel-claimed-domains/:claimedDomainId`: the route's adapter
// over the `releaseClaimedBoxelDomain` procedure
// (`realm-procedures/procedures/boxel-domains.ts`), served through `serve`.
// The answer is `204`.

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
  releaseClaimedBoxelDomain,
  type ReleaseClaimedBoxelDomainInput,
} from '../realm-procedures/procedures/boxel-domains.ts';

const codec: ServeCodec<
  ReleaseClaimedBoxelDomainInput,
  void,
  AdmittedRequester<'user'>
> = {
  target: callerTarget,
  async input(ctxt) {
    return {
      claimedDomainId: ctxt.params.claimedDomainId as string | undefined,
    };
  },
  async encode(ctxt) {
    await setContextResponse(ctxt, new Response(null, { status: 204 }));
  },
};

export default function handleDeleteBoxelClaimedDomainRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(releaseClaimedBoxelDomain, server, codec),
    async (ctxt, error) => {
      console.error('Error deleting claimed domain:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}
