// `POST /_archive-realm` and `POST /_unarchive-realm`: the codecs of the
// routes served from the `archiveRealm` and `unarchiveRealm` procedures
// (`realm-procedures/procedures/archive-realm.ts`). Each reads the realm
// from the body before Clear (`archiveTarget`) and answers the realm, archived
// or not, disclosed to its permission rows.

import {
  createResponse,
  SupportedMimeType,
  type Realm,
} from '@cardstack/runtime-common';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import type { ServeCodec } from '../realm-procedures/http.ts';
import type { ArchiveOutcome } from '../realm-procedures/procedures/archive-realm.ts';
import { archiveTarget } from './archive-realm-utils.ts';

function archiveCodec(
  action: 'archive' | 'unarchive',
): ServeCodec<Record<string, never>, ArchiveOutcome, UserRequester> {
  return {
    target: archiveTarget(action),
    async input() {
      return {};
    },
    async encode(ctxt, { realm, archived, permissions }) {
      await setContextResponse(
        ctxt,
        createResponse({
          body: JSON.stringify(
            {
              data: {
                type: 'realm',
                id: realm,
                attributes: { archived },
              },
            },
            null,
            2,
          ),
          init: {
            status: 200,
            headers: { 'content-type': SupportedMimeType.JSONAPI },
          },
          requestContext: withDisclosure({
            realm: { url: realm } as Realm,
            permissions,
          }),
        }),
      );
    },
  };
}

export const archiveRealmCodec = archiveCodec('archive');
export const unarchiveRealmCodec = archiveCodec('unarchive');
