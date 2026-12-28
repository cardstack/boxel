// `POST /_realm-event-rooms`: the codec of the route served from the
// `findRealmEventRooms` procedure (`realm-procedures/procedures/
// realm-event-rooms.ts`).
//
// Body: `{ realms: string[] }`. Answer: `{ rooms: { [realm]: roomId } }`,
// with `watched: string[]` beside it when the user watches any of them, and
// `capped: string[]` naming those a watch was refused for because the user or
// the realm already had as many as it may, each realm as the request spelled
// it. When a realm's room can't be looked up or created, the answer is a 503
// carrying the rooms that were found, so the host asks again rather than take
// the realm for one without a room.

import { SupportedMimeType } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  MAX_REALMS_PER_REQUEST,
  type RealmEventRooms,
  type RealmEventRoomsInput,
} from '../realm-procedures/procedures/realm-event-rooms.ts';

export const realmEventRoomsCodec: ServeCodec<
  RealmEventRoomsInput,
  RealmEventRooms,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let request = await fetchRequestFromContext(ctxt);
    let body: { realms?: unknown };
    try {
      body = JSON.parse(await request.text());
    } catch {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Request body is not valid JSON',
      );
    }
    let realms = body?.realms;
    if (
      !Array.isArray(realms) ||
      !realms.every((realm) => typeof realm === 'string')
    ) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Request body must be { "realms": string[] }',
      );
    }
    if (realms.length > MAX_REALMS_PER_REQUEST) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        `A request may name at most ${MAX_REALMS_PER_REQUEST} realms`,
      );
    }
    return { realms };
  },
  async encode(ctxt, { rooms, watched, capped, failed }) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          rooms,
          ...(watched.length > 0 ? { watched } : {}),
          ...(capped.length > 0 ? { capped } : {}),
        }),
        {
          status: failed ? 503 : 200,
          headers: { 'content-type': SupportedMimeType.JSON },
        },
      ),
    );
  },
};
