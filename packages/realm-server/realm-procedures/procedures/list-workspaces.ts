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
// What the credential itself limits is refused here, as `jwtMiddleware`
// refuses it on the route: a delegated session, and a credential good for
// one realm, list nothing, since neither is a user's own session with this
// server; and an OAuth token whose scopes read no realm is refused at its
// ceiling. Revocation is not checked here: the provider's lookup applies a
// grant's, and the session middleware a session's, when the requester is
// built.

import {
  ensureTrailingSlash,
  fetchReachableRealms,
  type RealmAction,
  type ReachableRealm,
} from '@cardstack/runtime-common';
import { AuthenticationErrorMessages } from '@cardstack/runtime-common/router';
import {
  realmPermissionScopes,
  stepUpScopes,
  type RealmOAuthResource,
} from '@cardstack/runtime-common/oauth-route-admission';
import type { OperationDescriptor } from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  readWorkspaceList,
  type WorkspaceListDeps,
} from '../../lib/workspace-list.ts';
import type { ServerProcedure } from '../procedure.ts';

// The call names nothing but its caller.
export type ListWorkspacesInput = Record<string, never>;

export interface ListWorkspacesHost extends WorkspaceListDeps {
  // The OAuth resource the caller's token is for, where there is one: its
  // scopes, which a ceiling refusal names the step-up scopes from (ADR 021
  // §1.3), and the challenge the adapter words that refusal with. The Boxel
  // API's on the route, the connector's own at `/mcp`. Undefined without the
  // provider, when no OAuth token reaches the procedure.
  oauthResource?: Pick<RealmOAuthResource, 'scopes' | 'challenge'>;
}

export interface WorkspaceList {
  realms: string[];
  // Each realm's `actions` are what this caller may do there: the user's
  // permissions, held to the caller's ceiling. In an archived realm they
  // apply once it is restored.
  reachableRealms: ReachableRealm[];
}

export const listWorkspacesDescriptor: OperationDescriptor<ListWorkspacesInput> =
  {
    name: 'listWorkspaces',
    level: 'read',
    posture: {},
  };

// Undefined when this server keeps no list for the user: a user of another
// homeserver, or the Matrix admin account (`readWorkspaceList`). That is not
// a refusal, and the route answers it 404.
export const listWorkspaces: ServerProcedure<
  ListWorkspacesInput,
  WorkspaceList | undefined,
  ListWorkspacesHost
> = async (_input, requester, host) => {
  if (requester.kind !== 'user') {
    return {
      refusal: true,
      kind: 'unauthenticated',
      reason: { code: 'authentication-required' },
      requester,
      message: 'a token is required',
    };
  }
  let user = requester.bearer;
  if (
    requester.via === 'delegated' ||
    requester.limits.boundRealm ||
    requester.limits.commandRealms
  ) {
    return {
      refusal: true,
      kind: 'final',
      reason: { code: 'authentication-required' },
      requester,
      effectiveUser: user,
      message: AuthenticationErrorMessages.TokenInvalid,
    };
  }
  // The ceiling first, and its refusal is final: a token with no scope that
  // reads a realm reads no workspace either, however many its user may
  // open. Worded as the realm words it.
  if (requester.oauth && !requester.limits.ceiling) {
    return {
      refusal: true,
      kind: 'final',
      reason: {
        code: 'ceiling-exceeded',
        scope: stepUpScopes(
          requester.oauth.scopes,
          realmPermissionScopes(
            host.oauthResource?.scopes ?? [],
            listWorkspacesDescriptor.level,
          ),
        ),
      },
      requester,
      effectiveUser: user,
      message: `requires ${listWorkspacesDescriptor.level}, scopes allow nothing`,
    };
  }
  let realms = await readWorkspaceList(host, user);
  if (realms === undefined) {
    return undefined;
  }
  let reachableRealms = await fetchReachableRealms(host.dbAdapter, {
    userId: user,
    realmURLs: [...new Set(realms.map(ensureTrailingSlash))],
    matrixServerName: host.matrixClient.serverName,
  });
  let { ceiling } = requester.limits;
  if (ceiling) {
    reachableRealms = reachableRealms.map((realm) => ({
      ...realm,
      actions: realm.actions.filter((action) => reaches(ceiling, action)),
    }));
  }
  return { realms, reachableRealms };
};

// Whether a ceiling lets the caller take `action`: a `read` ceiling reads,
// a `write` ceiling reads and writes, and no ceiling administers (ADR 021
// §1.3: no scope admits administering a realm).
function reaches(ceiling: 'read' | 'write', action: RealmAction): boolean {
  return action === 'read' || (action === 'write' && ceiling === 'write');
}
