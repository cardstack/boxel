// Identify for `POST /_delegate-session`: ai-bot signs the request body and a
// timestamp with the delegation secret
// (`runtime-common/user-delegated-realm-server-session.ts`). A request whose
// signature fails to verify is answered 401 here, as ADR 056 §1.5 lets the
// middleware that verifies a credential answer it, and a server with no
// delegation secret answers 503, since it has nothing to verify a signature
// with. Otherwise the caller is the ai-bot service, which the realm server's
// Clear admits only on the route that names it.
//
// The signature covers the body, so this reads it; the codec reads it again
// from the request's cached body (`fetchRequestFromContext`).

import type Koa from 'koa';
import { logger } from '@cardstack/runtime-common';
import {
  DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER,
  DELEGATED_USER_REALM_SESSION_TIMESTAMP_HEADER,
  verifyDelegatedUserRealmSessionRequest,
} from '@cardstack/runtime-common/user-delegated-realm-server-session';
import { tagGuard } from '../lib/route-guards.ts';
import {
  fetchRequestFromContext,
  sendResponseForError,
  sendResponseForUnauthorizedRequest,
  setRequester,
} from './index.ts';

const log = logger('realm:delegate-session');

export function aiBotDelegationAuthorization(
  aiBotDelegationSecret: string | undefined,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    if (!aiBotDelegationSecret) {
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        'Delegation endpoint is not configured',
      );
      return;
    }
    let request = await fetchRequestFromContext(ctxt);
    let auth = verifyDelegatedUserRealmSessionRequest({
      secret: aiBotDelegationSecret,
      timestamp: ctxt.get(DELEGATED_USER_REALM_SESSION_TIMESTAMP_HEADER),
      signature: ctxt.get(DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER),
      rawBody: await request.text(),
      now: Date.now(),
    });
    if (!auth.ok) {
      log.warn(`delegation request rejected: ${auth.reason}`);
      await sendResponseForUnauthorizedRequest(ctxt, auth.reason);
      return;
    }
    setRequester(ctxt, { kind: 'service', service: 'ai-bot' });
    await next();
  };
  return tagGuard(guard, { guard: 'aiBotDelegationAuthorization' });
}
