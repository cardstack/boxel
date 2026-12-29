// `createServerSession`: a realm-server session, in exchange for a Matrix
// OpenID token, as a procedure. The work of `POST /_server-session`, whose
// adapter is the route's codec (`handlers/handle-create-session.ts`): the
// host and boxel-cli sign in to the realm server here.
//
// The call presents no credential of the realm server's own: the OpenID token
// in the body is what it exchanges, and the work verifies it with the
// homeserver that issued it (`exchangeOpenIdToken`). So the descriptor opens
// the call to anyone, and the route identifies every caller as one who
// presented no credential. A user's first sign-in makes their session room,
// and the setup of an account is limited per network
// (`lib/session-room.ts`). A token nobody vouches for, a user with no
// account and a caller over that limit are answers, not refusals: each keeps
// the bytes the route has always answered with.

import {
  DBRateLimitStore,
  EXTENDED_SESSION_TOKEN_TTL,
  logger,
  SESSION_TOKEN_TTL,
} from '@cardstack/runtime-common';
import {
  exchangeOpenIdToken,
  type OpenIdSessionOutcome,
} from '@cardstack/runtime-common/matrix-backend-authentication';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import { createJWT } from '../../utils/jwt.ts';
import {
  AccountSetupAddressUnknown,
  AccountSetupRefused,
  AccountSetupUnavailable,
  ensureSessionRoom,
} from '../../lib/session-room.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server');

export interface CreateServerSessionInput {
  // The request body, which carries the OpenID token. The work reads it, and
  // answers a body that doesn't carry one.
  body: string;
  // The caller's network address, which the limit on setting up an account
  // counts under.
  clientAddress?: string;
}

export type ServerSessionOutcome =
  | OpenIdSessionOutcome
  | { kind: 'too-many-setups'; message: string; retryAfterMs: number }
  | { kind: 'address-unknown'; message: string }
  | { kind: 'setup-limit-unavailable'; message: string };

// What the procedure reads: the Matrix client the token is verified and a
// session room made with, the database, the key the session is minted with,
// and the limit on setting up an account.
type Reads = Pick<
  RealmServerDeps,
  'matrixClient' | 'dbAdapter' | 'realmSecretSeed' | 'accountSetupCallerLimit'
>;

// The call names nothing but its caller, who may be anyone.
export const createServerSessionDescriptor = {
  name: 'createServerSession',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user-or-anonymous' },
} as const satisfies ServerDescriptor<'user-or-anonymous'>;

export const createServerSession: ServerProcedure<
  CreateServerSessionInput,
  ServerSessionOutcome,
  'user-or-anonymous',
  Reads
> = defineProcedure(createServerSessionDescriptor, createServerSessionRun);

async function createServerSessionRun(
  { body, clientAddress }: CreateServerSessionInput,
  _clearance: ServerClearance<AdmittedRequester<'user-or-anonymous'>>,
  { matrixClient, dbAdapter, realmSecretSeed, accountSetupCallerLimit }: Reads,
): Promise<ServerSessionOutcome> {
  try {
    return await exchangeOpenIdToken(
      matrixClient,
      {
        // The realm server's own Matrix user has no session room, and its
        // session carries none.
        createJWT: async (user, sessionRoom, opts) =>
          createJWT(
            { user, sessionRoom: sessionRoom as string },
            realmSecretSeed,
            opts?.extendedLifetime
              ? EXTENDED_SESSION_TOKEN_TTL
              : SESSION_TOKEN_TTL,
          ),
        ensureSessionRoom: async (userId) =>
          await ensureSessionRoom(
            { dbAdapter, matrixClient },
            userId,
            undefined,
            {
              store: new DBRateLimitStore(dbAdapter),
              clientAddress,
              limit: accountSetupCallerLimit,
            },
          ),
      },
      body,
    );
  } catch (e: any) {
    if (e instanceof AccountSetupRefused) {
      return {
        kind: 'too-many-setups',
        message: e.message,
        retryAfterMs: e.retryAfterMs,
      };
    }
    if (e instanceof AccountSetupAddressUnknown) {
      return { kind: 'address-unknown', message: e.message };
    }
    if (e instanceof AccountSetupUnavailable) {
      return { kind: 'setup-limit-unavailable', message: e.message };
    }
    log.error(`Exception while creating a session on realm server`, e);
    throw new ProcedureFailure(500, `${e.message}: at ${e.stack}`);
  }
}
