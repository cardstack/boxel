// `GET /_boxel-claimed-domains?source_realm_url=…`: the route's adapter over
// the `readClaimedBoxelDomain` procedure
// (`realm-procedures/procedures/boxel-domains.ts`), served through `serve`.
// The answer is the caller's claim for the realm, a `claimed-domain`
// resource.

import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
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
  readClaimedBoxelDomain,
  type ClaimedBoxelDomain,
  type ReadClaimedBoxelDomainInput,
} from '../realm-procedures/procedures/boxel-domains.ts';

const codec: ServeCodec<
  ReadClaimedBoxelDomainInput,
  ClaimedBoxelDomain,
  AdmittedRequester<'user'>
> = {
  target: callerTarget,
  async input(ctxt) {
    return {
      sourceRealmURL: ctxt.query.source_realm_url as string | undefined,
    };
  },
  async encode(ctxt, claim) {
    await setContextResponse(ctxt, claimedDomainResponse(claim, 200));
  },
};

export default function handleGetBoxelClaimedDomainRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(readClaimedBoxelDomain, server, codec),
    async (ctxt, error) => {
      console.error('Error getting claimed domain:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}

// A claim as the routes answer it: a `claimed-domain` resource.
export function claimedDomainResponse(
  { id, hostname, subdomain, sourceRealmURL }: ClaimedBoxelDomain,
  status: 200 | 201,
): Response {
  return new Response(
    JSON.stringify(
      {
        data: {
          type: 'claimed-domain',
          id,
          attributes: { hostname, subdomain, sourceRealmURL },
        },
      },
      null,
      2,
    ),
    {
      status,
      headers: {
        'content-type': SupportedMimeType.JSONAPI,
      },
    },
  );
}
