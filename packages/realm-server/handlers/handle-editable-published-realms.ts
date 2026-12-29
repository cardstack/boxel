// `POST /_editable-published-realms`: the codec of the route served from the
// `openEditablePublishedRealms` procedure (`realm-procedures/procedures/
// editable-published-realms.ts`), which answers the published copies the
// caller may edit, each with a session, as a JSON:API list. A POST, as
// `/_realm-auth` is: it mints sessions, and gives an editor `write` on a copy
// they lack it on, so it is neither safe to prefetch nor to cache.

import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { OpenedPublishedRealm } from '../realm-procedures/procedures/editable-published-realms.ts';

export const editablePublishedRealmsCodec: ServeCodec<
  Record<string, never>,
  OpenedPublishedRealm[],
  UserRequester
> = {
  target: callerTarget,
  async input() {
    return {};
  },
  async encode(ctxt, realms) {
    let data = realms.map(({ url, sourceRealmURL, session }) => ({
      type: 'editable-published-realm',
      id: url,
      attributes: { sourceRealmURL, session },
    }));
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data }, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    );
  },
};
