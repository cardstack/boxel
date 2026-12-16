// `renewConnectSession`: a site renews its connect session, as a procedure
// (ADR 055). The route (`POST <realm>_connect-session/renew`) serves it
// through `Realm.serve`.
//
// The route admits any caller (`operationalEndpoint`), so Clear's
// connect-session admission, which refuses an expired session as dead, is not
// asked about it. The session is the procedure's input, and the procedure
// verifies it itself: ADR 056 §1.3's exception. A session renews while it is
// current or expired by less than a day, and a session replaced moments ago
// is given its successor, so the renewal is judged against the connection row
// and not against Clear's verdict on the session.
//
// The new session replaces the old, which stops working. Presenting a session
// that was already renewed ends the connection, except within a short grace
// after the renewal, when a tab that raced the renewing one is given the same
// new session. A connection renews for a bounded time after the visitor last
// signed in on the secure origin. What is checked is the connection row,
// never the visitor's sign-in on the secure origin, so Disconnect, a
// revocation or turning Connect off stops it at once.
//
// What the procedure refuses is a result (`ConnectRenewal`), not a `Refusal`:
// the answer a site reads is its own `connect-session-dead` error, whose
// `connectStatus` is `sign-in-again` when the visitor merely has to sign in
// again and `signed-out` otherwise, which the route's codec writes.

import {
  CONNECT_RENEWAL_EXPIRED_WINDOW_SEC,
  presentsAsConnectSession,
} from '../../connect-session.ts';
import type { ConnectStatus } from '../../connect-session.ts';
import { maskLoggedURL } from '../../logged-url.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export const CONNECT_SESSION_RENEW: RealmDescriptor = {
  name: 'connect-session.renew',
  level: 'write',
  posture: { operationalEndpoint: true },
};

export interface RenewConnectSessionInput {
  // The token the request's `Authorization` carries, if any.
  token: string | undefined;
  // The URL the request named (for the log).
  url: string;
}

export type ConnectRenewal =
  | {
      renewed: {
        token: string;
        realm: string;
        user: string;
        expiresAt: string;
      };
    }
  | { notFound: true }
  | { dead: ConnectStatus };

type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'connectEnabled'
  | 'connectClaimsOf'
  | 'isConnectSessionRevoked'
  | 'connectionStateOf'
  | 'renewConnectionOf'
  | 'signConnectSession'
  | 'warn'
>;

export const renewConnectSession: RealmProcedure<
  RenewConnectSessionInput,
  ConnectRenewal,
  Reads
> = defineProcedure(CONNECT_SESSION_RENEW, renew);

async function renew(
  { token, url }: RenewConnectSessionInput,
  _clearance: Clearance,
  host: Reads,
): Promise<ConnectRenewal> {
  if (!host.connectEnabled()) {
    return { notFound: true };
  }
  let dead = (why: string, status: ConnectStatus): ConnectRenewal => {
    host.warn(
      `connect session renewal refused for ${maskLoggedURL(url)}: ${why}`,
    );
    return { dead: status };
  };
  if (!token || !presentsAsConnectSession(token)) {
    return dead('no connect session', 'signed-out');
  }
  // An expired session still renews, for a day: its signature verified.
  let claims = host.connectClaimsOf(token);
  if (!claims) {
    return dead(
      `it did not verify or is not a session for ${host.realmURL}`,
      'signed-out',
    );
  }
  if (await host.isConnectSessionRevoked(claims)) {
    return dead(
      `the sessions of ${claims.user} were revoked after it was minted`,
      'signed-out',
    );
  }
  let state = await host.connectionStateOf(claims);
  if (!state || state.ended || !state.connectOn) {
    return dead(`connection ${claims.connection} is not live`, 'signed-out');
  }
  if (
    Math.floor(Date.now() / 1000) - claims.exp >
    CONNECT_RENEWAL_EXPIRED_WINDOW_SEC
  ) {
    return dead('it expired too long ago to renew', 'sign-in-again');
  }
  let renewal = await host.renewConnectionOf(claims);
  switch (renewal.outcome) {
    case 'renewed':
    case 'raced': {
      let session = host.signConnectSession({
        user: claims.user,
        connection: claims.connection,
        jti: renewal.jti,
      });
      return {
        renewed: {
          token: session.token,
          realm: host.realmURL,
          user: claims.user,
          expiresAt: session.expiresAt,
        },
      };
    }
    case 'sign-in-again':
      return dead(
        `connection ${claims.connection} has reached its renewal limit`,
        'sign-in-again',
      );
    case 'reused':
      return dead(
        `a session of connection ${claims.connection} that was already renewed was presented, so the connection ended`,
        'signed-out',
      );
    default:
      return dead(`connection ${claims.connection} is not live`, 'signed-out');
  }
}
