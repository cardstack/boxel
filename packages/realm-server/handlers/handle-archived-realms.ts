// `GET /_archived-realms`: the codec of the route served from the
// `listArchivedRealms` procedure (`realm-procedures/procedures/
// archived-realms.ts`), which answers the archived realms the caller
// administers as a JSON:API list.

import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { ArchivedRealm } from '../realm-procedures/procedures/archived-realms.ts';

export const archivedRealmsCodec: ServeCodec<
  Record<string, never>,
  ArchivedRealm[],
  UserRequester
> = {
  target: callerTarget,
  async input() {
    return {};
  },
  async encode(ctxt, realms) {
    let data = realms.map(
      ({ url, archivedAt, name, iconURL, backgroundURL }) => ({
        type: 'realm',
        id: url,
        attributes: { archivedAt, name, iconURL, backgroundURL },
      }),
    );
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data }, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    );
  },
};
