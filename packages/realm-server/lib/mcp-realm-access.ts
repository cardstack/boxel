// The realm server's `RealmAccess` (`@cardstack/mcp-server/src/realm-access`),
// in process: each call the connector's tools make is served through the
// procedure the route shares (ADR 057 §1.1), with the requester the `/mcp`
// controller built for the caller, so a tool and the route give one answer
// for one user. Today only `listWorkspaces` is served; every other call is
// refused `not-implemented` as a value (`realmAccessWith`).
//
// Nothing here decides a permission: the procedure holds each workspace's
// actions to the caller's ceiling, and refuses what the credential can't do
// (ADR 057 §1.2). This file only reshapes the procedure's answer into the
// contract's, and its refusal into the connector's code.

import {
  realmAccessWith,
  type RealmAccess,
  type RealmRefusal,
  type RealmRefusalCode,
  type Workspace,
} from '@cardstack/mcp-server/src/realm-access';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { ReachableRealm } from '@cardstack/runtime-common';
import type { RealmServerMcpCaller } from './mcp-telemetry.ts';
import {
  listWorkspaces,
  type ListWorkspacesHost,
} from '../realm-procedures/procedures/list-workspaces.ts';

export function inProcessRealmAccess(
  host: ListWorkspacesHost,
): RealmAccess<RealmServerMcpCaller> {
  return realmAccessWith<RealmServerMcpCaller>({
    async listWorkspaces(_input, caller) {
      let outcome = await listWorkspaces({}, caller.requester, host);
      if (isRefusal(outcome)) {
        return refusalOf(outcome);
      }
      // The route answers this 404: this server keeps no list for the user.
      if (outcome === undefined) {
        return {
          refused: 'not-found',
          message: 'this server keeps no workspace list for you',
        };
      }
      return {
        workspaces: outcome.reachableRealms.flatMap((realm) => {
          let workspace = workspaceOf(realm);
          return workspace ? [workspace] : [];
        }),
      };
    },
  });
}

// A reachable realm as a workspace of the connection: its actions, already
// held to the caller's ceiling, as the one level the connector names. A realm
// the connection may do nothing in (the route lists it, with no actions) is
// not a workspace of the connection.
function workspaceOf({
  url,
  archived,
  actions,
}: ReachableRealm): Workspace | undefined {
  let permission: Workspace['permission'] | undefined = actions.includes(
    'write',
  )
    ? 'write'
    : actions.includes('read')
      ? 'read'
      : undefined;
  return permission ? { url, archived, permission } : undefined;
}

// A procedure's refusal as the connector's: the reason's code, named as the
// contract names it, with the message the procedure worded. Every call the
// access serves maps its refusals here, so the connector names a refusal one
// way.
export function refusalOf(refusal: Refusal): RealmRefusal {
  return { refused: codeOf(refusal), message: refusal.message };
}

function codeOf({ reason }: Refusal): RealmRefusalCode {
  switch (reason.code) {
    case 'authentication-required':
    case 'token-refused':
    case 'token-not-in-header':
    case 'form-body-too-large':
      return 'authentication-required';
    case 'forbidden':
    case 'not-a-direct-writer':
    case 'route-not-mapped':
    case 'insufficient-scope':
    case 'assume-user':
      return 'forbidden';
    case 'archived':
      return 'archived';
    case 'ceiling-exceeded':
      return 'ceiling-exceeded';
    case 'http':
      return codeOfStatus(reason.response.status);
  }
}

// A refusal the realm words only as a response (ADR 055's remediation lists
// it), named by its status.
function codeOfStatus(status: number): RealmRefusalCode {
  switch (status) {
    case 401:
      return 'authentication-required';
    case 403:
      return 'forbidden';
    case 404:
      return 'not-found';
    case 429:
      return 'rate-limited';
    default:
      return 'unavailable';
  }
}
