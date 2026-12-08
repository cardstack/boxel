// `listWorkspaces`: the caller's workspaces, as a procedure. The work of
// `GET /_user-realms`, which the route's adapter (`handlers/
// handle-workspace-list.ts`) and any caller in the process call alike, so
// both give one answer for one requester. It mints no token:
// `POST /_realm-auth` is the list that does, for its own callers.
//
// The list is the user's own, and only ever the requester's: nothing in the
// input names a user. `realms` is the list as the account stores it
// (`app.boxel.realms`, in Matrix). `reachableRealms` is the part of it the
// caller can still open on this realm server, in list order, each marked
// archived or not and with what the caller may do there
// (`fetchReachableRealms`, capped by the caller's ceiling): not the realms
// whose permission was revoked, that were deleted, that are published copies,
// or that another realm server serves. Nothing is cached, so a permission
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
  type OAuthScope,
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
  // The scopes of the OAuth resource the caller's token is for, which a
  // ceiling refusal names the step-up scopes from (ADR 021 §1.3): the Boxel
  // API's on the route, the connector's own at `/mcp`.
  oauthScopes: readonly OAuthScope[];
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
  if (requester.via === 'delegated' || requester.limits.boundRealm) {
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
            host.oauthScopes,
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
