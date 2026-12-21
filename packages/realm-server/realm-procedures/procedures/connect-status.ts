// `connectStatus`: whether Boxel Connect is available on a site, as a
// procedure. The work of `GET /_connect-status`, which the route's adapter
// (`handlers/handle-host-urls.ts`) and any caller in the process call alike,
// for the Boxel bar a page on the site shows.
//
// Connect is available only when the realm server's flag is on and the
// site's origin is a realm's canonical, whole-origin host URL with its
// Connect switch on (`lib/boxel-connect.ts`); the answer then names the
// realm, and otherwise says nothing more. An archived realm serves nothing, so
// its site has no Connect. Host URLs are served with the realm
// server's protocol (`hostURLOfRow`), so a site on another protocol has none.
//
// Anyone may ask, signed in or not: the descriptor opens the call to callers
// with no credential, and the answer is the same for every caller.

import { param, query } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { hostKey } from '../../lib/realm-host-urls.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

export interface ConnectStatusInput {
  // The site's URL. Only its origin is read.
  site: URL;
}

// What the procedure reads: the database, the realm server's URL, and its
// Connect flag (off, no site has Connect).
type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'serverURL' | 'connectEnabled'
>;

export type ConnectStatus =
  | { available: true; realm: string }
  | { available: false };

// The call names nothing but its caller, who may be anyone.
export const connectStatusDescriptor: ServerDescriptor<'user-or-anonymous'> = {
  name: 'connectStatus',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user-or-anonymous' },
};

// A failure to read the database, worded to the caller and named in the log
// line.
export const CONNECT_STATUS_FAILURE = {
  answer: 'The Connect status of this site could not be read. Try again.',
  log: 'read the Connect status of a site',
};

export const connectStatus: ServerProcedure<
  ConnectStatusInput,
  ConnectStatus,
  'user-or-anonymous',
  Reads
> = defineProcedure(connectStatusDescriptor, connectStatusRun);

async function connectStatusRun(
  { site }: ConnectStatusInput,
  _clearance: ServerClearance<AdmittedRequester<'user-or-anonymous'>>,
  { dbAdapter, serverURL, connectEnabled }: Reads,
): Promise<ConnectStatus> {
  if (!connectEnabled || site.protocol !== new URL(serverURL).protocol) {
    return { available: false };
  }
  let [row] = (await query(dbAdapter, [
    `SELECT r.url FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id`,
    `LEFT JOIN realm_metadata m ON m.url = r.url`,
    `WHERE h.host =`,
    param(hostKey(site)),
    `AND h.path_prefix = '/' AND h.is_canonical AND h.connect_enabled`,
    `AND m.archived_at IS NULL`,
  ])) as unknown as { url: string }[];
  return row ? { available: true, realm: row.url } : { available: false };
}
