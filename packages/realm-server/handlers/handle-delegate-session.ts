// `POST /_delegate-session` `{ onBehalfOf, realm }`: the codec `serve` runs
// `mintDelegatedSession`
// (`realm-procedures/procedures/mint-delegated-session.ts`) with, behind
// `aiBotDelegationAuthorization` (`middleware/ai-bot-delegation.ts`).

import { SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
  setContextResponse,
} from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  DelegatedSessionOutcome,
  MintDelegatedSessionInput,
} from '../realm-procedures/procedures/mint-delegated-session.ts';

export const delegateSessionCodec: ServeCodec<
  MintDelegatedSessionInput,
  DelegatedSessionOutcome,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    return { body: await (await fetchRequestFromContext(ctxt)).text() };
  },
  async encode(ctxt, outcome) {
    switch (outcome.kind) {
      case 'bad-request':
        await sendResponseForBadRequest(ctxt, outcome.message);
        return;
      case 'no-read-access':
        await sendResponseForError(ctxt, 403, 'Forbidden', outcome.message);
        return;
      case 'session':
        await setContextResponse(
          ctxt,
          new Response(
            JSON.stringify(
              {
                token: outcome.token,
                realm: outcome.realm,
                permissions: ['read'],
              },
              null,
              2,
            ),
            { headers: { 'content-type': SupportedMimeType.JSON } },
          ),
        );
        return;
    }
  },
};
