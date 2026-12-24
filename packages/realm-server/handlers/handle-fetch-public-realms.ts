// `GET /_public-realms`: the codec of the route served from the
// `listPublicRealms` procedure (`realm-procedures/procedures/realm-lists.ts`).

import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { PublicRealmSummary } from '../realm-procedures/procedures/realm-lists.ts';

export const publicRealmsCodec: ServeCodec<
  Record<string, never>,
  PublicRealmSummary[],
  UserRequester
> = {
  target: callerTarget,
  async input() {
    return {};
  },
  async encode(ctxt, realms) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: realms.map(({ url, name, iconURL, backgroundURL }) => ({
            type: 'public-realm',
            id: url,
            attributes: { name, iconURL, backgroundURL },
          })),
        }),
        { headers: { 'content-type': SupportedMimeType.JSONAPI } },
      ),
    );
  },
};
