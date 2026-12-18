import {
  fetchSessionRoom,
  getOrCreateUser,
  upsertSessionRoom,
  type DBAdapter,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { addToCreditsLedger } from '@cardstack/billing/billing-queries';
import {
  CallerLimitAlert,
  parseCallerLimit,
  takeFromCallerLimit,
  type CallerLimit,
} from './oauth-provider/caller-limit.ts';
import { getLowCreditThreshold } from './daily-credit-grant-config.ts';

// How many accounts may be set up for the first time, counted as a caller
// limit (`oauth-provider/caller-limit.ts`): per address (an IPv4 address, or an
// IPv6 /64), per network (the IPv4 /24 or IPv6 /48 it is in, so a holder of
// many addresses is still one caller) and overall. An address gets a burst of
// 20, then one more a minute. Registration is open to anyone, and setting an
// account up makes a realm-server user and a credit grant. A shared address,
// such as a venue's, still fits a roomful of people signing up together.
export const ACCOUNT_SETUP_LIMIT: CallerLimit = Object.freeze({
  perAddress: Object.freeze({ requests: 20, windowSeconds: 1200 }),
  perNetwork: Object.freeze({ requests: 100, windowSeconds: 1200 }),
  overall: Object.freeze({ requests: 2000, windowSeconds: 1200 }),
  alertAfter: 500,
});

export const ACCOUNT_SETUP_LIMIT_VAR = 'BOXEL_ACCOUNT_SETUP_LIMIT';

// `parseCallerLimit`, with `ACCOUNT_SETUP_LIMIT`'s values for any part left
// out.
export function parseAccountSetupLimit(spec: string): CallerLimit | undefined {
  return parseCallerLimit(spec, ACCOUNT_SETUP_LIMIT);
}

// Counts first-time account setups. `clientAddress` is the `CLIENT_IP_HEADER`
// value; a request without a usable one is refused, since there is nothing to
// count it against. `limit` is `ACCOUNT_SETUP_LIMIT` unless set.
export interface AccountSetupLimit {
  store: RateLimitStore;
  clientAddress: string | undefined;
  limit?: CallerLimit;
}

// The caller has set up as many accounts as it may for now.
export class AccountSetupRefused extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('too many accounts were set up from this network; try again later');
    this.name = 'AccountSetupRefused';
    this.retryAfterMs = retryAfterMs;
  }
}

// The request's address couldn't be worked out, so no setup is admitted.
export class AccountSetupAddressUnknown extends Error {
  constructor() {
    super('accounts cannot be set up from this address');
    this.name = 'AccountSetupAddressUnknown';
  }
}

// The limit couldn't be read, so no setup is admitted.
export class AccountSetupUnavailable extends Error {
  constructor() {
    super('account setup is unavailable right now; try again later');
    this.name = 'AccountSetupUnavailable';
  }
}

// One alert per limit, so a flood warns operators once a minute however many
// setups it makes.
const alerts = new WeakMap<CallerLimit, CallerLimitAlert>();

function alertFor(limit: CallerLimit): CallerLimitAlert {
  let alert = alerts.get(limit);
  if (!alert) {
    alert = new CallerLimitAlert(
      limit,
      'account-setups',
      (l) =>
        `first-time account setups are running above ${l.alertAfter} of the overall limit of ${l.overall.requests} per ${l.overall.windowSeconds} seconds; once it is reached, no new account can be set up`,
    );
    alerts.set(limit, alert);
  }
  return alert;
}

// Takes one account setup from the caller's budgets. Throws
// `AccountSetupRefused`, `AccountSetupAddressUnknown` or
// `AccountSetupUnavailable` when it can't. With no limit at all (a caller that
// isn't serving a request) nothing is counted.
export async function takeAccountSetup(
  limit: AccountSetupLimit | undefined,
): Promise<void> {
  if (!limit) {
    return;
  }
  let callerLimit = limit.limit ?? ACCOUNT_SETUP_LIMIT;
  let outcome = await takeFromCallerLimit(
    limit.store,
    'account-setup',
    limit.clientAddress,
    callerLimit,
  );
  alertFor(callerLimit).note(outcome);
  if (outcome.admitted) {
    return;
  }
  switch (outcome.reason) {
    case 'unknown-address':
      throw new AccountSetupAddressUnknown();
    case 'unavailable':
      throw new AccountSetupUnavailable();
    case 'limited':
      throw new AccountSetupRefused(outcome.retryAfterSeconds * 1000);
  }
}

// The room the realm server messages a user in, made on their first sign-in
// to Boxel along with their realm-server user and its first credit grant.
// Returns the room, existing or new. A first-time setup takes a token from
// `accountSetupLimit` before anything is made; a user with a room is not
// counted.
export async function ensureSessionRoom(
  {
    dbAdapter,
    matrixClient,
  }: { dbAdapter: DBAdapter; matrixClient: MatrixClient },
  userId: string,
  registrationToken?: string,
  accountSetupLimit?: AccountSetupLimit,
): Promise<string> {
  let sessionRoom = await fetchSessionRoom(dbAdapter, userId);
  if (sessionRoom) {
    return sessionRoom;
  }
  await takeAccountSetup(accountSetupLimit);
  let { user, created } = await getOrCreateUser(
    dbAdapter,
    userId,
    registrationToken,
  );
  if (created) {
    let lowCreditThreshold = getLowCreditThreshold();
    if (lowCreditThreshold != null) {
      await addToCreditsLedger(dbAdapter, {
        userId: user.id,
        creditAmount: lowCreditThreshold,
        creditType: 'daily_credit',
        subscriptionCycleId: null,
      });
    }
  }
  sessionRoom = await matrixClient.createDM(userId);
  await upsertSessionRoom(dbAdapter, userId, sessionRoom);
  return sessionRoom;
}
