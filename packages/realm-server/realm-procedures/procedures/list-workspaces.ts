// `listWorkspaces`: the caller's workspaces, as a procedure. The work of
// `GET /_user-realms`, which the route's adapter (`handlers/
// handle-workspace-list.ts`) and any caller in the process call alike, so
// both give one answer for one requester. It mints no token:
// `POST /_realm-auth` is the list that does, for its own callers.
//
// The list is the user's own, and only ever the requester's: nothing in the
// input names a user. `realms` is the list as the account stores it
// (`app.boxel.realms`, in Matrix). `reachableRealms` is the part of it the
// user can still open on this realm server, in list order, each marked
// archived or not and with what this caller may do there
// (`fetchReachableRealms`, held to the caller's ceiling): not the realms
// whose permission was revoked, that were deleted, that are published copies,
// or that another realm server serves. A realm the caller's own credential
// can't use is still listed, since the route lists it, with what the caller
// may do there, which may be nothing: a caller that wants only the realms its
// credential can use reads `actions`. Nothing is cached, so a permission
// removed between two calls is gone on the second.
//
// The procedure admits nobody itself: the realm server's Clear does, as the
// descriptor below asks (`clear.ts`). A caller who isn't a user, a delegated
// session, a credential good for one realm, a command session, and an OAuth
// token whose scopes read no realm are refused there, before the procedure
// runs. Revocation is settled earlier still: the provider's lookup applies a
// grant's, and the session middleware a session's, when the requester is
// built.

import {
  ensureTrailingSlash,
  fetchReachableRealms,
  type RealmAction,
  type ReachableRealm,
} from '@cardstack/runtime-common';
import { readWorkspaceList } from '../../lib/workspace-list.ts';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { ceilingReaches } from '../clear.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// The call names nothing but its caller.
export type ListWorkspacesInput = Record<string, never>;

export interface WorkspaceList {
  realms: string[];
  // Each realm's `actions` are what this caller may do there: the user's
  // permissions, held to the caller's ceiling. In an archived realm they
  // apply once it is restored.
  reachableRealms: ReachableRealm[];
}

// The call names nothing but its caller, who must be a user: Clear refuses
// a credential that is not the user's own with this server, and an OAuth
// token whose ceiling reads nothing.
// How a failure to read the list (the homeserver or the database didn't
// answer) is worded to the caller and named in the log line, by the route and
// by `/mcp` alike.
export const LIST_WORKSPACES_FAILURE = {
  answer: 'Your workspace list could not be read. Try again.',
  log: 'read the workspace list',
};

export const listWorkspacesDescriptor = {
  name: 'listWorkspaces',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

// What the procedure reads the list and the permissions with: the
// database, and the Matrix client with the admin credentials the list is
// read under.
type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'matrixClient' | 'matrixAdminUsername' | 'matrixAdminPassword'
>;

// The procedure, as `execute` runs it for the route and for the connector
// alike. Undefined when this server keeps no list for the user: a
// user of another homeserver, or the Matrix admin account
// (`readWorkspaceList`). That is not a refusal, and the route answers it
// 404.
export const listWorkspaces: ServerProcedure<
  ListWorkspacesInput,
  WorkspaceList | undefined,
  'user',
  Reads
> = defineProcedure(listWorkspacesDescriptor, listWorkspacesRun);

async function listWorkspacesRun(
  _input: ListWorkspacesInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<WorkspaceList | undefined> {
  let { bearer: user, limits } = clearance.requester;
  let realms = await readWorkspaceList(host, user);
  if (realms === undefined) {
    return undefined;
  }
  let reachableRealms = await fetchReachableRealms(host.dbAdapter, {
    userId: user,
    realmURLs: [...new Set(realms.map(ensureTrailingSlash))],
    matrixServerName: host.matrixClient.serverName,
  });
  // The ceiling shapes the answer: it admits nothing, which Clear did.
  let { ceiling } = limits;
  if (ceiling) {
    reachableRealms = reachableRealms.map((realm) => ({
      ...realm,
      actions: realm.actions.filter((action) => reaches(ceiling, action)),
    }));
  }
  return { realms, reachableRealms };
}

// Whether a ceiling lets the caller take `action` in a realm: the level the
// action is, held to the ceiling as Clear holds a call (`ceilingReaches`).
// Owning a realm is administering it, which no ceiling reaches.
function reaches(ceiling: 'read' | 'write', action: RealmAction): boolean {
  return (
    (action === 'read' || action === 'write') && ceilingReaches(ceiling, action)
  );
}
