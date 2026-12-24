// The provider's events that operators chart and alert on, each one JSON line
// on the `boxel:oauth-provider` channel. A line carries the event's fields
// and `message`, the plain sentence an operator reads, so a search for the
// sentence still finds it. The other lines on the channel stay plain text.
//
// An event names a user, a grant and a network only by pseudonym: enough to
// tell one from another in a count, never the value. A user or grant is
// named by a hash of its row ID (`pseudonym`), which is random, so an
// operator finds the row in SQL, for example
// `WHERE left(encode(sha256(id::text::bytea), 'hex'), 16) = '<user>'` on
// `users`, or the same on `oauth_provider_grants`, and nobody can work
// back from the hash. A network is named by a keyed hash
// (`networkPseudonym`): there are few enough networks to hash every one,
// so a plain hash would name it. A token, code, confirmation code, ticket
// or interaction ID never reaches an event.

// This module imports only types from the rest of the provider: it is
// imported by modules early in the provider's import graph
// (`caller-limit.ts`), and a value import back into that graph would leave
// their classes uninitialized.

import { createHash, createHmac } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  CLIENT_IP_HEADER,
  logger,
  networkRateLimitKey,
  parseIP,
  type DBAdapter,
} from '@cardstack/runtime-common';
import type {
  OAuthCaller,
  OAuthCallerRefusal,
} from '@cardstack/runtime-common/oauth-route-admission';
import type { NetworkMatch } from './network-binding.ts';

export const OAUTH_PROVIDER_CHANNEL = 'boxel:oauth-provider';

const log = logger(OAUTH_PROVIDER_CHANNEL);

// 16 hex characters standing for a user, a grant or a network.
export type Pseudonym = string;

export type OAuthProviderEvent =
  // A flow refused before consent (`authorization.ts`), by Boxel's checks
  // or the library's, or a device sign-in refused when it starts
  // (`device.ts`, `flow` `device`).
  | {
      event: 'authorization-refused';
      reason: string;
      error: string;
      client: string;
      network?: Pseudonym;
      flow?: 'device';
      // A `confirmation-code` refusal says what was wrong with the code:
      // `missing` from an app that must send one (a boxel-cli older than
      // the code), `malformed`, or `unexpected` from an app that never sends
      // one. Never the code itself.
      confirmationCode?: ConfirmationCodeProblem;
    }
  // A decision on the authorize page (`consent.ts`) or the device page
  // (`device.ts`, `flow` `device`).
  | {
      event: 'consent';
      outcome: 'allowed' | 'denied';
      client: string;
      user?: Pseudonym;
      network?: Pseudonym;
      renew: boolean;
      flow?: 'device';
    }
  // A user code typed into the device page that names no pending sign-in:
  // none was issued (`unknown`), it expired, or it was already decided.
  | {
      event: 'device-code-refused';
      reason: 'unknown' | 'expired' | 'decided';
      user?: Pseudonym;
      network?: Pseudonym;
    }
  // A code exchange (`issued`) or refresh that succeeded. A code exchange by
  // a pre-registered app on the user's computer adds how its network compares
  // with the one whose browser finished the flow (`network-binding.ts`):
  // `other` is the exchange coming from another network than the one that
  // consented.
  // A code exchange names the grant's user, so an alert can count how many
  // users' exchanges came from another network.
  | {
      event: 'token-issued' | 'token-refreshed';
      client: string;
      grant?: Pseudonym;
      user?: Pseudonym;
      networkMatch?: NetworkMatch;
    }
  // The token endpoint refused an exchange or refresh. A code exchange
  // refused for coming from another network than the browser that allowed
  // the flow adds `networkMatch` (`other`), as `token-issued` would have,
  // with the grant it ended and its user.
  | {
      event: 'token-refused';
      error: string;
      client: string;
      network?: Pseudonym;
      networkMatch?: NetworkMatch;
      grant?: Pseudonym;
      user?: Pseudonym;
    }
  // A spent authorization or device code, or a used refresh token outside
  // its grace, came back: its grant is ended (`reuse`). It names the grant's
  // client and user, so an alert can tell one user's copied token from an
  // app's bug across many users; both are missing when the grant's row
  // can't be read.
  | {
      event: 'reuse';
      what: 'authorization code' | 'device code' | 'refresh token';
      grant: Pseudonym;
      client?: string;
      user?: Pseudonym;
      network?: Pseudonym;
    }
  | {
      event: 'grant-ended';
      reason: string;
      client: string;
      grant: Pseudonym;
      user: Pseudonym;
    }
  // A session revocation or password change ended a user's grants.
  | {
      event: 'grants-ended';
      reason: 'sessions-revoked';
      count: number;
      user: Pseudonym;
    }
  // A resource refused a call: the lookup's reasons (`unknown`, `expired`,
  // `revoked`, `wrong-resource`), or a token it accepted on a route no scope
  // maps (`route-not-mapped`) or without the scope the route needs
  // (`insufficient-scope`). `resource` is a resource ID, or `Boxel API` for
  // the realm server's own routes. A verified caller's refusal names the
  // route it was refused at (`refusedRoute`); the lookup's come before any
  // route is judged, and name none.
  | {
      event: 'resource-refused';
      reason: string;
      resource: string;
      client?: string;
      grant?: Pseudonym;
      user?: Pseudonym;
      route?: string;
    }
  // Traffic past a limit's alert mark (`OperatorAlert`), naming the limit
  // and its numbers, so an alert can say which of them it was.
  | ({ event: 'rate-limit-alert' } & RateLimitAlertFacts);

export type ConfirmationCodeProblem = 'missing' | 'malformed' | 'unexpected';

// The limits that warn operators before they refuse everyone:
// - `flows-started`: OAuth flows started, in the browser or on a device
//   (`authorization.ts`, `device.ts`);
// - `device-codes-entered`: user codes typed into the device page;
// - `failed-token-requests`: failed requests to the token and revocation
//   endpoints (`token-limit.ts`);
// - `new-clients`: clients registered or first fetched by their metadata
//   document (`new-client-limit.ts`);
// - `unconnected-clients`: registered clients that never connected
//   (`unconnected-client-cap.ts`);
// - `account-setups`: Boxel accounts set up for the first time
//   (`session-room.ts`);
// - `realm-downloads`: realms downloaded by callers who aren't signed in
//   (`handle-download-realm.ts`).
export type RateLimitAlertName =
  | 'flows-started'
  | 'device-codes-entered'
  | 'failed-token-requests'
  | 'new-clients'
  | 'unconnected-clients'
  | 'account-setups'
  | 'realm-downloads';

// A limit's warning in numbers: past `alertMark` it warns, at `refusedAt` it
// refuses everyone, both within `windowSeconds` for a limit that refills (a
// cap on clients doesn't).
export interface RateLimitAlertFacts {
  limit: RateLimitAlertName;
  alertMark: number;
  refusedAt: number;
  windowSeconds?: number;
}

// The first 16 hex characters of a random row ID's SHA-256.
export function pseudonym(value: string): Pseudonym {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

let networkKey: Buffer | undefined;

// Keys network pseudonyms with a key derived from the realm server's secret
// seed, so every replica names a network alike and only the server can.
// The provider sets it when it starts (`startOAuthProvider`).
export function setNetworkPseudonymKey(realmSecretSeed: string): void {
  networkKey = createHmac('sha256', realmSecretSeed)
    .update('boxel:oauth-provider network pseudonym')
    .digest();
}

// The pseudonym of a network, as the IPv4 /24 or IPv6 /48 the rate limits
// group a caller by. Undefined before the key is set.
export function networkPseudonym(network: string): Pseudonym | undefined {
  return networkKey
    ? createHmac('sha256', networkKey)
        .update(network, 'utf8')
        .digest('hex')
        .slice(0, 16)
    : undefined;
}

// The pseudonym of the network a request came from, or undefined when its
// address can't be read.
export function networkOf(ctxt: {
  req: IncomingMessage;
}): Pseudonym | undefined {
  let address = ctxt.req.headers[CLIENT_IP_HEADER];
  let parsed = typeof address === 'string' ? parseIP(address) : undefined;
  return parsed ? networkPseudonym(networkRateLimitKey(parsed)) : undefined;
}

// The pseudonym of a user named by Matrix ID, from their `users.id`.
// Undefined when there is no such row, or it can't be read: an event never
// holds up the request it records.
export async function userPseudonym(
  dbAdapter: DBAdapter,
  matrixUserId: string,
): Promise<Pseudonym | undefined> {
  try {
    let [row] = (await dbAdapter.execute(
      `SELECT id FROM users WHERE matrix_user_id = $1`,
      { bind: [matrixUserId] },
    )) as { id: string }[];
    return row ? pseudonym(row.id) : undefined;
  } catch {
    return undefined;
  }
}

// How a refusal names the route it was refused at, so the alerts can tell
// many routes refused from one route refused many times: the method and the
// path pattern its router registered, never the URL, whose path carries
// realm names and card IDs. A realm route is named without its MIME type, so
// the realm routes that share a pattern are one route here. Its pattern is
// the realm's own, written as registered after `<realm>` (some are regular
// expressions, and the fallback serve's is `*`); a realm-server route's is
// the server's; an `/mcp` tool is named `MCP <tool>`. A call that reached no
// router route is named by its method, and in a realm by `<realm>` too.
export type RefusedRoute =
  | { on: 'server'; method: string; path: string | undefined }
  | { on: 'realm'; method: string; path: string | undefined }
  | { on: 'mcp'; tool: string };

export function refusedRoute(route: RefusedRoute): string {
  if (route.on === 'mcp') {
    return `MCP ${route.tool}`;
  }
  if (!route.path) {
    return route.on === 'realm'
      ? `${route.method} <realm> (no route)`
      : `${route.method} (no route)`;
  }
  if (route.on === 'realm') {
    return `${route.method} <realm>${route.path}`;
  }
  return `${route.method} ${route.path}`;
}

// A verified caller refused at a route: the event names its client (as
// `clientIdForLogs` names it), grant, user and the route (`refusedRoute`),
// and `message` is the line's own sentence.
export function logCallerRefused(
  caller: OAuthCaller,
  client: string,
  reason: OAuthCallerRefusal,
  resource: string,
  route: string,
  message: string,
): void {
  logOAuthEvent(
    'info',
    {
      event: 'resource-refused',
      reason,
      resource,
      client,
      grant: pseudonym(caller.grantId),
      user: pseudonym(caller.userId),
      route,
    },
    message,
  );
}

// Nothing but the JSON goes on the line, so Loki's `json` stage reads it.
export function logOAuthEvent(
  level: 'info' | 'warn',
  event: OAuthProviderEvent,
  message: string,
): void {
  log[level](
    JSON.stringify({ channel: OAUTH_PROVIDER_CHANNEL, ...event, message }),
  );
}
