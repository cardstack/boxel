import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  sendResponseForNotFound,
  setContextResponse,
} from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  FetchUserDocument,
  FetchUserInput,
} from '../realm-procedures/procedures/user.ts';

// `GET /_user`: the caller's billing account. The route's codec around
// `fetchUser` (`realm-procedures/procedures/user.ts`), which `serve` runs:
// the call names nothing but its caller, and the account is answered as the
// procedure's JSON:API document, or 404 when this server has none for them.
export const fetchUserCodec: ServeCodec<
  FetchUserInput,
  FetchUserDocument | undefined,
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  async encode(ctxt, document) {
    if (!document) {
      await sendResponseForNotFound(ctxt, 'user is not found');
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(document), {
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    );
  },
};
