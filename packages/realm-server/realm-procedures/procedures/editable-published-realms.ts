// `openEditablePublishedRealms`: the published copies the caller may edit,
// each with a session that writes it, as a procedure. The work of
// `POST /_editable-published-realms`, whose adapter is
// `handlers/handle-editable-published-realms.ts`: the workspace chooser lists
// these as legacy published workspaces.
//
// `mintRealmSessions` leaves published realms out, since what it reads also
// decides what a render, the indexer and a policy session reach. They are
// listed here instead, for their editors alone.
//
// Which copies are listed, and that listing one gives its editor `write`
// there, is `admitPublishedRealmEditor`'s to decide. So the call writes, and
// asks for `write`: a session that only reads isn't admitted.

import {
  admitPublishedRealmEditor,
  SESSION_TOKEN_TTL,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { createJWT } from '../../jwt.ts';
import { realmEventDispatcher } from '../../realm-event-dispatcher.ts';
import { syncRealmEventRoom } from '../../realm-event-rooms.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { unprocessable } from '../work-refusals.ts';
import { ensureSessionRoom } from './mint-realm-sessions.ts';

export interface OpenedPublishedRealm {
  url: string;
  // The workspace the copy was made from.
  sourceRealmURL: string;
  // The caller's session in the copy, which claims `write`.
  session: string;
}

// The call names nothing but its caller, who must be a user. It mints
// sessions, so the connector may not make it (ADR 056 §1.5).
export const openEditablePublishedRealmsDescriptor = {
  name: 'openEditablePublishedRealms',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'matrixClient'
  | 'matrixServerName'
  | 'realmSecretSeed'
  | 'serverURL'
>;

export const openEditablePublishedRealms: ServerProcedure<
  Record<string, never>,
  OpenedPublishedRealm[],
  'user',
  Reads
> = defineProcedure(
  openEditablePublishedRealmsDescriptor,
  async (
    _input: Record<string, never>,
    clearance: ServerClearance<UserRequester>,
    { dbAdapter, matrixClient, matrixServerName, realmSecretSeed, serverURL },
  ): Promise<OpenedPublishedRealm[] | Refusal> => {
    let userId = clearance.requester.bearer;
    // As `mintRealmSessions` refuses: a session's room is kept on the user's
    // row.
    if (!(await getUserByMatrixUserId(dbAdapter, userId))) {
      return unprocessable(clearance.requester, 'User in JWT not found');
    }
    let realms = await admitPublishedRealmEditor(
      dbAdapter,
      userId,
      matrixServerName,
    );
    if (realms.length === 0) {
      return [];
    }
    // The realm's event room holds the users its grants name, so a new grant
    // invites its user. Not awaited: it is paced behind the realm's events
    // and never rejects. The caller needs no word that their realms changed:
    // this answer is that word. Permissions are read afresh on each request,
    // and a session minted before the grant is refused for the one it no
    // longer matches, so nothing cached needs clearing.
    for (let { url, granted } of realms) {
      if (granted) {
        void syncRealmEventRoom({
          realmURL: url,
          matrixClient,
          dbAdapter,
          dispatcher: realmEventDispatcher(),
        });
      }
    }
    let sessionRoom = await ensureSessionRoom(userId, {
      dbAdapter,
      matrixClient,
    });
    return realms.map(({ url, sourceRealmURL, permissions }) => ({
      url,
      sourceRealmURL,
      session: createJWT(
        {
          user: userId,
          realm: url,
          permissions,
          sessionRoom,
          realmServerURL: serverURL,
        },
        SESSION_TOKEN_TTL,
        realmSecretSeed,
      ),
    }));
  },
);
