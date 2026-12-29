// `connectCode`: a visitor's consent for a site, as a procedure. The work of
// `POST /_connect-code`, which the route's adapter
// (`handlers/handle-connect.ts`) and any caller in the process call alike.
//
// It records the visitor's connection (and, when they allowed the site just
// now, their consent for it) and answers the single-use code the
// site exchanges at its realm for a connect session (ADR 052), with the URL
// the secure origin sends the visitor back to. Like the preview, it is the
// visitor's own, asked of Clear's secure window session, and it admits
// nobody itself. A site that can't be connected on, a visitor over the
// rate limit and a rate limit that can't be read are answers, not refusals.

import {
  counterKey,
  isRateLimitUnavailable,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import { CONNECT_RETURN_PATH } from '@cardstack/runtime-common/connect-session';
import {
  connectSite,
  hasConnectConsent,
  issueConnectCode,
  type ConnectRefusal,
} from '../../lib/connect-sessions.ts';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// How many codes one visitor may be issued for one site.
export const CONNECT_CODE_LIMIT = { burst: 10, refillPerMinute: 5 };

export interface ConnectCodeInput {
  // The page the visitor is on. Its host picks the site.
  site: URL;
  deviceId: string;
  deviceLabel?: string;
  nonceHash: string;
  // The visitor allowed the site on the consent screen. Without it, the code
  // is issued only on the visitor's standing consent for the site.
  allowed: boolean;
}

// What the procedure reads: the database, and the store its rate limit is
// kept in (which the route hands the database's).
type Reads = Pick<RealmServerDeps, 'dbAdapter'> & {
  rateLimitStore: RateLimitStore;
};

export type ConnectCodeOutcome =
  | { code: string; returnURL: string }
  | { notConnectable: ConnectRefusal }
  | { consentRequired: true }
  | { tooManyRequests: { retryAfterSeconds: number } }
  | { unavailable: true };

// The call names nothing but its caller, who must be signed in at the secure
// window, and must be the user's own session there. Recording a connection
// writes.
export const connectCodeDescriptor: ServerDescriptor<'user'> = {
  name: 'connectCode',
  level: 'write',
  target: 'caller',
  posture: {
    callers: 'user',
    ownSessionOnly: true,
    requiresSecureSession: true,
    secureSessionClient: 'window',
    messages: {
      ownSession: 'this can be done only in the secure window’s own session',
      secureSession: 'this session is signed out',
    },
  },
};

export const connectCode: ServerProcedure<
  ConnectCodeInput,
  ConnectCodeOutcome,
  'user',
  Reads
> = defineProcedure(connectCodeDescriptor, connectCodeRun);

async function connectCodeRun(
  input: ConnectCodeInput,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter, rateLimitStore }: Reads,
): Promise<ConnectCodeOutcome> {
  let user = clearance.requester.bearer;
  let found = await connectSite(dbAdapter, input.site);
  if ('refused' in found) {
    return { notConnectable: found.refused };
  }
  let { ok: site } = found;
  if (!input.allowed && !(await hasConnectConsent(dbAdapter, { user, site }))) {
    return { consentRequired: true };
  }
  let taken = await rateLimitStore.take(
    counterKey('connect-code', user, site.origin),
    CONNECT_CODE_LIMIT,
  );
  if (!taken.admitted) {
    return isRateLimitUnavailable(taken)
      ? { unavailable: true }
      : { tooManyRequests: { retryAfterSeconds: taken.retryAfterSeconds } };
  }
  let code = await issueConnectCode(dbAdapter, {
    user,
    site,
    deviceId: input.deviceId,
    deviceLabel: input.deviceLabel,
    nonceHash: input.nonceHash,
    allowed: input.allowed,
  });
  if (code === 'connect-off') {
    return { notConnectable: 'connect-off' };
  }
  if (code === 'consent-required') {
    return { consentRequired: true };
  }
  return {
    code,
    returnURL: `${site.origin}/${CONNECT_RETURN_PATH}#code=${encodeURIComponent(code)}`,
  };
}
