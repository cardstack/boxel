// `endConnectSession`: a site ends its own connection with the connect
// session it holds, expired or not (ADR 052 §1.4), as a procedure (ADR 055).
// The route (`DELETE <realm>_connect-session`) serves it through
// `Realm.serve`.
//
// The route admits any caller (`operationalEndpoint`), so Clear's
// connect-session admission, which refuses an expired session as dead, is not
// asked about it. The session is the procedure's input, and the procedure
// verifies it itself: ADR 056 §1.3's one exception. A call that presents no
// connect session, or one that does not verify, is answered as `signed-out`.
// What the procedure refuses is a result (`ConnectDisconnect`), not a
// `Refusal`: the answer a site reads is its own `connect-session-dead` error,
// which the route's codec writes.

import { presentsAsConnectSession } from '../../connect-session.ts';
import type { ConnectSessionClaims } from '../../connect-session.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export const CONNECT_SESSION_DELETE: RealmDescriptor = {
  name: 'connect-session.delete',
  level: 'write',
  posture: { operationalEndpoint: true },
};

export interface EndConnectSessionInput {
  // The token the request's `Authorization` carries, if any.
  token: string | undefined;
}

export type ConnectDisconnect = { ended: true } | { dead: 'signed-out' };

type Reads = Pick<
  RealmProcedureHost,
  'connectClaimsOf' | 'endConnectSessionConnection'
>;

export const endConnectSession: RealmProcedure<
  EndConnectSessionInput,
  ConnectDisconnect,
  Reads
> = defineProcedure(CONNECT_SESSION_DELETE, end);

async function end(
  { token }: EndConnectSessionInput,
  _clearance: Clearance,
  host: Reads,
): Promise<ConnectDisconnect> {
  let claims: ConnectSessionClaims | undefined =
    token && presentsAsConnectSession(token)
      ? host.connectClaimsOf(token)
      : undefined;
  if (!claims) {
    return { dead: 'signed-out' };
  }
  await host.endConnectSessionConnection(claims);
  return { ended: true };
}
