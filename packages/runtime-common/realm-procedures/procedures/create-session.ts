// `createSession`: a Matrix user's OpenID token, exchanged for a session in
// this realm, as a procedure (ADR 055). The work of the session route
// (`POST <realm>_session`), which serves it through `Realm.serve`, so the
// realm's Clear judges the call like any other.
//
// The route admits any caller, anonymous included: what authorizes the
// exchange is the OpenID token in its body, which is the procedure's input
// and not a credential Clear identifies. The homeserver that issued the token
// says whom it vouches for (ADR 004 §1.3), and the session is minted for that
// user with their permissions in this realm.
//
// A body that asks for nothing a session can be minted from, and a token its
// homeserver doesn't vouch for, are refused (`invalid-input`) in the route's
// own words. A Matrix user with no Boxel account is a result
// (`{ noAccount }`), which the route's codec answers as its 403.

import {
  signInWithOpenIdToken,
  type MatrixSignIn,
  type SessionRequest,
} from '../../matrix-backend-authentication.ts';
import type { RealmPermissions } from '../../index.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { invalidInput } from '../work-refusal.ts';

// Admits every caller: `operationalEndpoint` is what lets Clear take a call
// that presents no credential, and keeps the route reachable while the realm
// is archived.
export const SESSION_CREATE: RealmDescriptor = {
  name: 'session.create',
  level: 'write',
  posture: { operationalEndpoint: true },
};

// What the body asked for, or the message for a body that asks for nothing a
// session can be minted from.
export type CreateSessionInput = SessionRequest | { malformed: string };

export type SessionCreated =
  // The session, a JWT.
  | { issued: string }
  // The user the token vouches for has no Boxel account on this realm
  // server; the message says so.
  | { noAccount: string };

type Reads = Pick<RealmProcedureHost, keyof MatrixSignIn | 'mintSession'>;

export const createSession: RealmProcedure<
  CreateSessionInput,
  SessionCreated,
  Reads
> = defineProcedure(SESSION_CREATE, create);

async function create(
  input: CreateSessionInput,
  clearance: Clearance,
  host: Reads,
): Promise<SessionCreated | Refusal> {
  // The sign-in the realm server's own session route runs too, with the
  // realm's Matrix client.
  let signedIn = await signInWithOpenIdToken(input, host);
  if ('invalid' in signedIn) {
    return invalidInput(clearance, signedIn.invalid);
  }
  if ('noAccount' in signedIn) {
    return signedIn;
  }
  // A realm session's lifetime is the realm's own: an extended lifetime is a
  // request the realm doesn't grant, so `extendedLifetime` is not read.
  return {
    issued: await host.mintSession({
      user: signedIn.user,
      sessionRoom: signedIn.sessionRoom,
      rows: clearance.rows,
    }),
  };
}

// What `mintSession` mints a session from: the user, their session room
// (none for the realm's own Matrix user), and the realm's permission rows the
// call was judged against, from which the user's permissions are read.
export interface SessionGrant {
  user: string;
  sessionRoom: string | undefined;
  rows: RealmPermissions;
}
