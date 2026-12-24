// `GET /_catalog-realms`: the codec of the route served from the
// `listCatalogRealms` procedure (`realm-procedures/procedures/realm-lists.ts`),
// which answers anyone.

import { SupportedMimeType } from '@cardstack/runtime-common';
import type {
  AnonymousRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { CatalogRealm } from '../realm-procedures/procedures/realm-lists.ts';

export { resetCatalogRealms } from '../realm-procedures/procedures/realm-lists.ts';

export const catalogRealmsCodec: ServeCodec<
  Record<string, never>,
  CatalogRealm[],
  UserRequester | AnonymousRequester
> = {
  target: callerTarget,
  async input() {
    return {};
  },
  async encode(ctxt, realms) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data: realms }), {
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    );
  },
};
