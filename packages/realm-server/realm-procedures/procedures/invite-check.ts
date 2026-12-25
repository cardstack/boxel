// `checkInvite`: may two Matrix users share a room, as a procedure. The work
// of `GET /_invite-check`, whose adapter (`handlers/handle-invite-check.ts`)
// and any caller in the process run it alike.
//
// The homeserver's invite module asks it. ADR 011 §1.5 lets two end users
// share a room only when §1.2 lets each see the other's Matrix id, which is
// when each holds a permission row naming them in the same realm. Only the
// realm server knows those rows, so before an end user is invited, the
// module asks here about each end user the room would hold with them, passed
// as `inviter`: the invite's sender when that is an end user, and every end
// user already joined or invited. It treats anything but an allowed answer
// as a denial.
//
// A service user (`isBotAccount` on the paired homeserver, which includes
// this server's own account) may share a room with anyone: a room may hold
// any number of service users beside its end users. The module recognizes
// them by the same naming convention and never asks about one; this work
// allows them the same way, so its answer never depends on which side asked.
//
// The answer is read fresh from the database on each call, like every
// permission check, so a removed grant stops counting at once.
//
// The procedure admits nobody itself: the realm server's Clear admits only
// the homeserver, which its Identify recognized by the Matrix module secret
// (ADR 011 §1.6), as the descriptor below asks (`clear.ts`).

import {
  isBotAccount,
  logger,
  shareARealmGrant,
  userIdFromUsername,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server');

// The two users the room would hold, each a fully qualified Matrix id.
export interface CheckInviteInput {
  inviter: string;
  invitee: string;
}

export interface InviteCheck {
  allowed: boolean;
}

export const checkInviteDescriptor = {
  name: 'checkInvite',
  level: 'read',
  target: 'server',
  posture: { callers: 'service', service: { name: 'homeserver' } },
} as const satisfies ServerDescriptor<'service'>;

type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'matrixClient'>;

export const checkInvite: ServerProcedure<
  CheckInviteInput,
  InviteCheck,
  'service',
  Reads
> = defineProcedure(checkInviteDescriptor, checkInviteRun);

async function checkInviteRun(
  { inviter, invitee }: CheckInviteInput,
  _clearance: ServerClearance<ServiceRequester>,
  { dbAdapter, matrixClient }: Reads,
): Promise<InviteCheck> {
  // This server's own account is named by its full id: the same localpart on
  // another homeserver is someone else's account.
  let ownUserId = userIdFromUsername(
    matrixClient.username,
    matrixClient.serverName,
  );
  let isServiceUser = (userId: string) =>
    isBotAccount(userId, matrixClient.serverName) || userId === ownUserId;
  let allowed =
    isServiceUser(inviter) ||
    isServiceUser(invitee) ||
    (await shareARealmGrant(dbAdapter, inviter, invitee));
  if (!allowed) {
    log.info(
      `[invite-check] ${inviter} and ${invitee} may not share a room: they share no realm grant`,
    );
  }
  return { allowed };
}
