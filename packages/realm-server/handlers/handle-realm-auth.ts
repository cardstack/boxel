// `POST /_realm-auth`: the codec `serve` runs `mintRealmSessions`
// (`realm-procedures/procedures/mint-realm-sessions.ts`) with.
//
// `?include-public=false` limits the answer to the realms the user has a
// permission row of their own for, the set the host lists as the user's
// workspaces, less those that hide from it
// (`RealmConfig.hiddenFromWorkspaceLists`). `?include-public=true` adds every realm anyone may read, for a
// client that wants a session for any realm it may read. Without the
// parameter, those realms are included, which clients that predate it rely
// on for their sessions in public realms.

import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  MintRealmSessionsInput,
  RealmSessions,
} from '../realm-procedures/procedures/mint-realm-sessions.ts';

export const realmAuthCodec: ServeCodec<
  MintRealmSessionsInput,
  RealmSessions,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    return {
      includePublicRealms:
        ctxt.URL.searchParams.get('include-public') !== 'false',
    };
  },
  async encode(ctxt, sessions) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(sessions, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
