// `connectPreview`: what the consent page shows before a visitor allows a
// site to connect (ADR 052), as a procedure. The work of
// `POST /_connect-preview`, which the route's adapter
// (`handlers/handle-connect.ts`) and any caller in the process call alike.
//
// The answer is the site's origin and the one workspace it would reach, with
// what the visitor may do there. It is the visitor's own: the descriptor asks
// Clear for the secure window's live session and nothing else, so the
// procedure admits nobody itself. A site that can't be connected on is an
// answer, not a refusal: `notConnectable` names why.

import { findRealm } from '../../lib/realm-routing.ts';
import {
  connectPermission,
  connectSite,
  hasConnectConsent,
  type ConnectRefusal,
} from '../../lib/connect-sessions.ts';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

export interface ConnectPreviewInput {
  // The page the visitor is on. Its host picks the site.
  site: URL;
}

// What the procedure reads: the database, the realms it finds the site's
// realm among, and the Matrix client's server name.
type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'realms' | 'reconciler' | 'matrixClient'
>;

export interface ConnectPreview {
  origin: string;
  // The visitor's consent for this site and workspace stands, so the secure
  // origin asks for the code without showing the consent screen.
  remembered: boolean;
  workspaces: {
    url: string;
    name: string;
    iconURL: string | null;
    permission: 'read' | 'write' | 'policy';
  }[];
}

export type ConnectPreviewOutcome =
  | ConnectPreview
  | { notConnectable: ConnectRefusal };

// The call names nothing but its caller, who must be signed in at the secure
// window, and must be the user's own session there.
export const connectPreviewDescriptor: ServerDescriptor<'user'> = {
  name: 'connectPreview',
  level: 'read',
  target: 'caller',
  posture: {
    callers: 'user',
    ownSessionOnly: true,
    requiresSecureSession: true,
    secureSessionClient: 'window',
    messages: {
      ownSession: 'this can be done only in the secure window’s own session',
      secureSession: 'this session is signed out',
    },
  },
};

export const connectPreview: ServerProcedure<
  ConnectPreviewInput,
  ConnectPreviewOutcome,
  'user',
  Reads
> = defineProcedure(connectPreviewDescriptor, connectPreviewRun);

async function connectPreviewRun(
  { site: page }: ConnectPreviewInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<ConnectPreviewOutcome> {
  let found = await connectSite(host.dbAdapter, page);
  if ('refused' in found) {
    return { notConnectable: found.refused };
  }
  let { ok: site } = found;
  let served = await findRealm(new URL(site.realmURL), host);
  let realm = await served?.mount();
  let info = realm ? await realm.getRealmInfo() : undefined;
  return {
    origin: site.origin,
    remembered: await hasConnectConsent(host.dbAdapter, {
      user: clearance.requester.bearer,
      site,
    }),
    workspaces: [
      {
        url: site.realmURL,
        name: info?.name ?? site.realmURL,
        iconURL: info?.iconURL ?? null,
        permission: await connectPermission(
          host.dbAdapter,
          site.realmURL,
          clearance.requester.bearer,
          host.matrixClient.serverName,
        ),
      },
    ],
  };
}
