// `exchangeConnectCode`: a site's single-use connect code, exchanged for a
// connect session in this realm (ADR 052 §1.2), as a procedure (ADR 055). The
// route (`POST <realm>_connect-session`) serves it through `Realm.serve`, so
// the realm's Clear judges the call like any other.
//
// The route admits any caller, anonymous included: what authorizes the
// exchange is the code and the nonce in its body, which are the procedure's
// input and not a credential Clear identifies, so Clear has nothing to verify.
// The code is spent on the first attempt, whatever its outcome. It must have
// been issued for this realm, within the last minute, to the origin the
// request comes from, against the hash of the nonce.
//
// A call this refuses is a result (`ConnectExchange`), not a `Refusal`: the
// wire answer a site reads is its own JSON:API error, which the route's codec
// writes.

import { maskLoggedURL } from '../../logged-url.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// Admits every caller: `operationalEndpoint` is what lets Clear take a call
// that presents no credential, and keeps the route reachable while the realm
// is archived.
export const CONNECT_SESSION_CREATE: RealmDescriptor = {
  name: 'connect-session.create',
  level: 'write',
  posture: { operationalEndpoint: true },
};

export type ConnectExchangeInput =
  // What the body held, with the origin the request came from and the URL it
  // named (for the log).
  | {
      code: string;
      nonce: string;
      origin: string | null;
      url: string;
    }
  // The body could not be read; the title says why.
  | { malformed: string };

export type ConnectExchange =
  | {
      issued: {
        token: string;
        realm: string;
        user: string;
        expiresAt: string;
      };
    }
  | { refused: { status: 400 | 404; title: string } };

type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'connectEnabled'
  | 'spendConnectCode'
  | 'mintConnectSession'
  | 'warn'
>;

export const exchangeConnectCode: RealmProcedure<
  ConnectExchangeInput,
  ConnectExchange,
  Reads
> = defineProcedure(CONNECT_SESSION_CREATE, exchange);

const CANNOT_BE_USED = {
  refused: { status: 400, title: 'this connect code cannot be used' },
} as const;

async function exchange(
  input: ConnectExchangeInput,
  _clearance: Clearance,
  host: Reads,
): Promise<ConnectExchange> {
  if (!host.connectEnabled()) {
    return { refused: { status: 404, title: 'Not Found' } };
  }
  if ('malformed' in input) {
    return { refused: { status: 400, title: input.malformed } };
  }
  let spent = await host.spendConnectCode(await sha256Base64URL(input.code));
  if (
    !spent ||
    input.origin !== spent.origin ||
    (await sha256Base64URL(input.nonce)) !== spent.nonceHash
  ) {
    host.warn(
      `connect code refused for ${maskLoggedURL(input.url)}: ${!spent ? 'no live code for this realm' : 'its origin or nonce does not match'}`,
    );
    return CANNOT_BE_USED;
  }
  let session = await host.mintConnectSession(spent);
  if (!session) {
    return CANNOT_BE_USED;
  }
  return {
    issued: {
      token: session.token,
      realm: host.realmURL,
      user: spent.user,
      expiresAt: session.expiresAt,
    },
  };
}

async function sha256Base64URL(text: string): Promise<string> {
  let digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  let binary = '';
  for (let byte of new Uint8Array(digest)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
