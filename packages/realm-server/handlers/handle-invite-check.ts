import { SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { HOMESERVER } from '../middleware/service-callers.ts';
import { type ServeCodec, serverTarget } from '../realm-procedures/http.ts';
import type {
  CheckInviteInput,
  InviteCheck,
} from '../realm-procedures/procedures/invite-check.ts';
import { invalidInput } from '../realm-procedures/work-refusals.ts';

// What `GET /_invite-check` answers while no Matrix module secret is
// configured, before Identify (`homeserverAuthorization`) can recognize anyone.
export const INVITE_CHECK_UNCONFIGURED =
  'Invite check endpoint is not configured';

// The route's codec around `checkInvite`: the two users come from the query,
// and the answer is `{ allowed }`, which the homeserver's invite module reads.
export const inviteCheckCodec: ServeCodec<
  CheckInviteInput,
  InviteCheck,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let inviter = ctxt.URL.searchParams.get('inviter');
    let invitee = ctxt.URL.searchParams.get('invitee');
    if (!inviter || !invitee) {
      return invalidInput(
        HOMESERVER,
        `inviter and invitee params must be specified`,
      );
    }
    for (let userId of [inviter, invitee]) {
      if (!userId.startsWith('@') || !userId.includes(':')) {
        return invalidInput(
          HOMESERVER,
          `inviter and invitee must be fully-qualified matrix user ids (got "${userId}")`,
        );
      }
    }
    return { inviter, invitee };
  },
  async encode(ctxt, { allowed }) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ allowed }), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
