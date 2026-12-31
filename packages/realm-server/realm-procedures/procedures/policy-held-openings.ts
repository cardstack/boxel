// The shared-key openings a realm's policy holds back from people who aren't
// signed in (`policy-share-audit.ts` in runtime-common), as procedures: the
// work of `GET /_policy-held-openings?realm=<url>`, which shows them as the
// audit a person confirms them from, and `POST /_policy-held-openings`, which
// allows them. The codecs are in `handlers/handle-key-shares.ts`.
//
// Only a realm's direct writers may ask, and only in their own session: an
// OAuth token never allows what the realm holds back (ADR 021 §1.6).

import type { PolicyShareAudit } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { Realm } from '@cardstack/runtime-common';
import {
  confirmHeldSharedKeyOpenings,
  heldSharedKeyOpeningsAudit,
} from '../../lib/policy-share-audit.ts';
import { findRealm } from '../../lib/realm-routing.ts';
import { UserKeyError } from '../../lib/user-keys.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  ServerDescriptor,
  ServerPosture,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { refusalOrFailure, refuseOrFail } from '../work-refusals.ts';

const DIRECT_WRITERS: ServerPosture<'user'> = {
  callers: 'user',
  asAdministrator: true,
  asPerson: true,
  ownSessionOnly: true,
  messages: {
    forbidden: () =>
      "only the workspace's administrators can see or confirm what its policy opens",
  },
};

export interface HeldSharedKeyOpenings {
  realm: string;
  // What is held, as a policy save would show it; undefined when nothing
  // held opens a share.
  audit: PolicyShareAudit | undefined;
}

export interface AllowHeldSharedKeyOpeningsInput {
  // The confirmation of the audit the person was shown.
  confirmation: string;
}

export const listHeldSharedKeyOpeningsDescriptor: ServerDescriptor<'user'> = {
  name: 'listHeldSharedKeyOpenings',
  level: 'read',
  target: 'realm',
  posture: DIRECT_WRITERS,
};

export const allowHeldSharedKeyOpeningsDescriptor: ServerDescriptor<'user'> = {
  name: 'allowHeldSharedKeyOpenings',
  level: 'write',
  target: 'realm',
  posture: DIRECT_WRITERS,
};

type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'realms' | 'reconciler' | 'sendEvent'
>;

export const listHeldSharedKeyOpenings: ServerProcedure<
  Record<string, never>,
  HeldSharedKeyOpenings,
  'user',
  Reads
> = defineProcedure(
  listHeldSharedKeyOpeningsDescriptor,
  async (_input, clearance, host) => {
    let realm = await mounted(clearance, host);
    let held = await heldSharedKeyOpeningsAudit(
      host.dbAdapter,
      realm,
      clearance.requester.bearer,
    );
    return { realm: realm.url, audit: held?.shown };
  },
);

export const allowHeldSharedKeyOpenings: ServerProcedure<
  AllowHeldSharedKeyOpeningsInput,
  { realm: string },
  'user',
  Reads
> = defineProcedure(
  allowHeldSharedKeyOpeningsDescriptor,
  async (
    { confirmation },
    clearance,
    host,
  ): Promise<{ realm: string } | Refusal> => {
    let realm = await mounted(clearance, host);
    try {
      await confirmHeldSharedKeyOpenings(
        { dbAdapter: host.dbAdapter, sendEvent: host.sendEvent },
        realm,
        clearance.requester.bearer,
        confirmation,
      );
    } catch (e) {
      if (e instanceof UserKeyError) {
        return refuseOrFail(
          refusalOrFailure(clearance.requester, e.status, e.message),
        );
      }
      throw e;
    }
    return { realm: realm.url };
  },
);

async function mounted(
  { subject }: ServerClearance<UserRequester>,
  { dbAdapter, realms, reconciler }: Reads,
): Promise<Realm> {
  if (subject.kind !== 'realm') {
    throw new Error('a call about a realm was cleared without one');
  }
  let realmURL = subject.realm;
  let served = await findRealm(new URL(realmURL), {
    realms,
    reconciler,
    dbAdapter,
  });
  let realm = await served?.mount();
  if (!realm || realm.url !== realmURL) {
    throw new Error(`${realmURL} could not be mounted`);
  }
  return realm;
}
