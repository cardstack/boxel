import {
  counterKey,
  fetchSessionRoom,
  getOrCreateUser,
  isRateLimitUnavailable,
  upsertSessionRoom,
  type DBAdapter,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { addToCreditsLedger } from '@cardstack/billing/billing-queries';
import { getLowCreditThreshold } from './daily-credit-grant-config.ts';

// How many accounts one network (an IPv4 address, or an IPv6 /64) may set up
// for the first time: a burst of 20, then one more a minute. Registration is
// open to anyone, and setting an account up makes a realm-server user and a
// credit grant. A shared address, such as a venue's, still fits a roomful of
// people signing up together.
export const ACCOUNT_SETUP_LIMIT = { burst: 20, refillPerMinute: 1 };

export type AccountSetupRate = typeof ACCOUNT_SETUP_LIMIT;

// The `burst/refillPerMinute` spelling the realm server's environment uses,
// for example `20/1`. Both are whole numbers of at least one.
export function parseAccountSetupLimitSpec(
  spec: string | undefined,
): AccountSetupRate | undefined {
  let match = spec?.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match || Number(match[1]) < 1 || Number(match[2]) < 1) {
    return undefined;
  }
  return { burst: Number(match[1]), refillPerMinute: Number(match[2]) };
}

// Counts first-time account setups per network. `clientAddress` is the key the
// request's network is counted under; a request without one (no address
// header) is not limited. `rate` is the burst and refill the network gets,
// `ACCOUNT_SETUP_LIMIT` unless set.
export interface AccountSetupLimit {
  store: RateLimitStore;
  clientAddress?: string;
  rate?: AccountSetupRate;
}

// The network has set up as many accounts as it may for now.
export class AccountSetupRefused extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('too many accounts were set up from this network; try again later');
    this.name = 'AccountSetupRefused';
    this.retryAfterMs = retryAfterMs;
  }
}

// The limit couldn't be read, so no setup is admitted.
export class AccountSetupUnavailable extends Error {
  constructor() {
    super('account setup is unavailable right now; try again later');
    this.name = 'AccountSetupUnavailable';
  }
}

// Takes one account setup from the network's budget. Throws
// `AccountSetupRefused` or `AccountSetupUnavailable` when it can't.
export async function takeAccountSetup(
  limit: AccountSetupLimit | undefined,
): Promise<void> {
  if (!limit?.clientAddress) {
    return;
  }
  let outcome = await limit.store.take(
    counterKey('account-setup', limit.clientAddress),
    limit.rate ?? ACCOUNT_SETUP_LIMIT,
  );
  if (outcome.admitted) {
    return;
  }
  if (isRateLimitUnavailable(outcome)) {
    throw new AccountSetupUnavailable();
  }
  throw new AccountSetupRefused(outcome.retryAfterSeconds * 1000);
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
