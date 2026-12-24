// `fetchUser` and `createUser`: the caller's own billing account, read and
// created, as procedures. The work of `GET /_user` and `POST /_user`, whose
// adapters (`handlers/handle-fetch-user.ts`, `handlers/handle-create-user.ts`)
// and any caller in the process run them alike.
//
// The account is only ever the requester's: nothing in the input names a
// user. The procedures admit nobody themselves: the realm server's Clear does,
// as each descriptor asks (`clear.ts`), so a caller who isn't a user, and a
// credential that isn't the user's own with this server, is refused before
// the work runs. Neither route is in the Boxel API's route map, so an OAuth
// token is refused before Clear.

import {
  getOrCreateUser,
  type Plan,
  type SubscriptionCycle,
} from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  addToCreditsLedger,
  getCurrentActiveSubscription,
  getDailyCreditGrantInfo,
  getMostRecentSubscriptionCycle,
  getPlanById,
  getUserByMatrixUserId,
  sumUpCreditsLedger,
} from '@cardstack/billing/billing-queries';
import {
  getLowCreditThreshold,
  getNextDailyCreditGrantAt,
  parseLowCreditThreshold,
} from '../../lib/daily-credit-grant-config.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

// The caller's account as `GET /_user` answers it: a JSON:API document with
// the user's credits, and their subscription and its plan, or the free plan
// when they have none.
export type FetchUserDocument = {
  data: {
    type: 'user';
    id: string;
    attributes: {
      matrixUserId: string;
      stripeCustomerId: string;
      stripeCustomerEmail: string;
      creditsAvailableInPlanAllowance: number;
      creditsIncludedInPlanAllowance: number;
      extraCreditsAvailableInBalance: number;
      lowCreditThreshold: number | null;
      lastDailyCreditGrantAt: number | null;
      nextDailyCreditGrantAt: number | null;
      dailyCreditGrantCount: number;
    };
    relationships: {
      subscription: {
        data: {
          type: 'subscription';
          id: string;
        };
      } | null;
    };
  };
  included:
    | [
        {
          type: 'subscription';
          id: string;
          attributes: {
            startedAt: number;
            endedAt: number | null;
            status: string;
          };
          relationships: {
            plan: {
              data: {
                type: 'plan';
                id: string;
              };
            };
          };
        },
        {
          type: 'plan';
          id: string;
          attributes: {
            name: string;
            monthlyPrice: number;
            creditsIncluded: number;
          };
        },
      ]
    | null;
};

// The call names nothing but its caller.
export type FetchUserInput = Record<string, never>;

export const fetchUserDescriptor = {
  name: 'fetchUser',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

// The caller's account, or undefined when this server has no account for
// them, which the route answers 404.
export const fetchUser: ServerProcedure<
  FetchUserInput,
  FetchUserDocument | undefined,
  'user',
  Reads
> = defineProcedure(fetchUserDescriptor, fetchUserRun);

async function fetchUserRun(
  _input: FetchUserInput,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter }: Reads,
): Promise<FetchUserDocument | undefined> {
  let user = await getUserByMatrixUserId(dbAdapter, clearance.requester.bearer);
  if (!user) {
    return undefined;
  }

  let currentActiveSubscription = await getCurrentActiveSubscription(
    dbAdapter,
    user.id,
  );
  let currentSubscriptionCycle: SubscriptionCycle | null = null;
  let plan: Plan | null = null;
  if (currentActiveSubscription) {
    [currentSubscriptionCycle, plan] = await Promise.all([
      getMostRecentSubscriptionCycle(dbAdapter, currentActiveSubscription.id),
      getPlanById(dbAdapter, currentActiveSubscription.planId),
    ]);
  }

  let creditsAvailableInPlanAllowance: number | null = null;
  let creditsIncludedInPlanAllowance: number | null = null;
  let extraCreditsAvailableInBalance: number | null;
  let [dailyCreditGrantInfo, lowCreditThreshold] = await Promise.all([
    getDailyCreditGrantInfo(dbAdapter, user.id),
    Promise.resolve(getLowCreditThreshold()),
  ]);
  let { lastDailyCreditGrantAt, dailyCreditGrantCount } = dailyCreditGrantInfo;

  if (currentSubscriptionCycle) {
    [
      creditsAvailableInPlanAllowance,
      creditsIncludedInPlanAllowance,
      extraCreditsAvailableInBalance,
    ] = await Promise.all([
      sumUpCreditsLedger(dbAdapter, {
        creditType: ['plan_allowance', 'plan_allowance_used'],
        subscriptionCycleId: currentSubscriptionCycle.id,
      }),
      sumUpCreditsLedger(dbAdapter, {
        creditType: ['plan_allowance'],
        subscriptionCycleId: currentSubscriptionCycle.id,
      }),
      sumUpCreditsLedger(dbAdapter, {
        creditType: [
          'extra_credit',
          'extra_credit_used',
          'daily_credit',
          'daily_credit_used',
        ],
        userId: user.id,
      }),
    ]);
  } else {
    extraCreditsAvailableInBalance = await sumUpCreditsLedger(dbAdapter, {
      creditType: [
        'extra_credit',
        'extra_credit_used',
        'daily_credit',
        'daily_credit_used',
      ],
      userId: user.id,
    });
  }

  let nextDailyCreditGrantAt =
    lowCreditThreshold == null ? null : getNextDailyCreditGrantAt();

  return {
    data: {
      type: 'user',
      id: user.id,
      attributes: {
        matrixUserId: user.matrixUserId,
        stripeCustomerId: user.stripeCustomerId,
        stripeCustomerEmail: user.stripeCustomerEmail,
        creditsAvailableInPlanAllowance,
        creditsIncludedInPlanAllowance,
        extraCreditsAvailableInBalance,
        lowCreditThreshold,
        lastDailyCreditGrantAt,
        nextDailyCreditGrantAt,
        dailyCreditGrantCount,
      },
      relationships: {
        subscription: currentActiveSubscription
          ? {
              data: {
                type: 'subscription',
                id: currentActiveSubscription.id,
              },
            }
          : null,
      },
    },
    included:
      currentActiveSubscription && plan
        ? [
            {
              type: 'subscription',
              id: currentActiveSubscription.id,
              attributes: {
                startedAt: currentActiveSubscription.startedAt,
                endedAt: currentActiveSubscription.endedAt ?? null,
                status: currentActiveSubscription.status,
              },
              relationships: {
                plan: {
                  data: {
                    type: 'plan',
                    id: plan.id,
                  },
                },
              },
            },
            {
              type: 'plan',
              id: plan.id,
              attributes: {
                name: plan.name,
                monthlyPrice: plan.monthlyPrice,
                creditsIncluded: plan.creditsIncluded,
              },
            },
          ]
        : [
            {
              type: 'plan',
              id: 'free',
              attributes: {
                name: 'Free',
                monthlyPrice: 0,
                creditsIncluded: 0,
              },
            },
          ],
  } as FetchUserDocument;
}

// The registration token the caller signed up with, as the body names it,
// which the new account records.
export interface CreateUserInput {
  registrationToken?: string;
}

export const createUserDescriptor = {
  name: 'createUser',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

// Makes the caller's account, unless it exists. A new account starts with
// the daily credit grant's allowance. A server whose low-credit threshold is
// misconfigured fails the call with the configuration's own message, before
// anything is written.
export const createUser: ServerProcedure<CreateUserInput, void, 'user', Reads> =
  defineProcedure(createUserDescriptor, createUserRun);

async function createUserRun(
  { registrationToken }: CreateUserInput,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter }: Reads,
): Promise<void> {
  let lowCreditThreshold: number;
  try {
    lowCreditThreshold = parseLowCreditThreshold();
  } catch (error) {
    throw new ProcedureFailure(500, (error as Error).message);
  }

  let { user, created } = await getOrCreateUser(
    dbAdapter,
    clearance.requester.bearer,
    registrationToken,
  );

  if (created) {
    await addToCreditsLedger(dbAdapter, {
      userId: user.id,
      creditAmount: lowCreditThreshold,
      creditType: 'daily_credit',
      subscriptionCycleId: null,
    });
  }
}
