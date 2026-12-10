// The realm server's `RealmAccess` (`@cardstack/mcp-server/src/realm-access`),
// in process: each call the connector's tools make is cleared by the realm
// server's Clear and served through the procedure the route shares (ADR 057
// §1.1, ADR 056 §1.5), with the requester the `/mcp` controller built for the
// caller, so a tool and the route give one answer for one user. The calls served are the ones named below; every other call
// is refused `not-implemented` as a value (`realmAccessWith`).
//
// Nothing here decides a permission: Clear refuses what the credential can't
// do, and the procedure holds each workspace's actions to the caller's
// ceiling (ADR 057 §1.2). This file only reshapes the procedure's answer into the
// contract's, and its refusal into the connector's code. A call that fails
// outright (the homeserver or the store did not answer) is refused
// `unavailable`, worded as the route words its 503, and reported to Sentry. Its
// `boxel:mcp` line names the user only by pseudonym and holds none of the
// error's text, which can carry a Matrix ID (ADR 054 §1.3).

import * as Sentry from '@sentry/node';
import { logger } from '@cardstack/runtime-common';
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
import { MCP_CHANNEL, type RealmServerMcpCaller } from './mcp-telemetry.ts';
import { pseudonym } from './oauth-provider/events.ts';
import { clear, type ClearHost } from '../realm-procedures/clear.ts';
import {
  listWorkspaces,
  listWorkspacesDescriptor,
  type ListWorkspacesHost,
} from '../realm-procedures/procedures/list-workspaces.ts';

const log = logger(MCP_CHANNEL);

// What the access serves its calls with: each procedure's host, and what
// the realm server's Clear asks, for the `/mcp` resource's scopes.
export type InProcessRealmAccessHost = ListWorkspacesHost & ClearHost;

export function inProcessRealmAccess(
  host: InProcessRealmAccessHost,
): RealmAccess<RealmServerMcpCaller> {
  return realmAccessWith<RealmServerMcpCaller>({
    async listWorkspaces(_input, caller) {
      let outcome;
      try {
        // Clear, then the procedure, as the route's middleware and adapter
        // do: a throw from either is the same failure to the caller.
        let clearance = await clear(
          caller.requester,
          listWorkspacesDescriptor,
          { kind: 'caller' },
          host,
        );
        outcome = isRefusal(clearance)
          ? clearance
          : await listWorkspaces({}, clearance, host);
      } catch (e: any) {
        log.error(
          `could not read the workspace list of user ${pseudonym(caller.oauthCaller.userId)}; the error is in Sentry`,
        );
        Sentry.captureException(e);
        return {
          refused: 'unavailable',
          message: 'Your workspace list could not be read. Try again.',
        };
      }
      if (isRefusal(outcome)) {
        return connectorRefusal(outcome);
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
// held to the caller's ceiling, as the one level the connector names, where
// `write` includes reading. A realm the connection may not read (the route
// lists it with no actions, or with `write` alone, which the realm refuses to
// grant) is not a workspace of the connection: every tool reads a workspace
// before it writes to it.
function workspaceOf({
  url,
  archived,
  actions,
}: ReachableRealm): Workspace | undefined {
  if (!actions.includes('read')) {
    return undefined;
  }
  return {
    url,
    archived,
    permission: actions.includes('write') ? 'write' : 'read',
  };
}

// A procedure's refusal as the connector's: the reason's code, named as the
// contract names it, with the message the procedure worded. Every call the
// access serves maps its refusals here, so the connector names a refusal one
// way. A reason that carries more than its code (the scopes a step-up needs)
// keeps it only in the message, which the procedure worded with it.
export function connectorRefusal(refusal: Refusal): RealmRefusal {
  return { refused: codeOf(refusal), message: refusal.message };
}

function codeOf({ reason }: Refusal): RealmRefusalCode {
  switch (reason.code) {
    case 'authentication-required':
    case 'token-refused':
      return 'authentication-required';
    // A token sent where the route doesn't take one, or a body too large to
    // read: the request was malformed, not unauthenticated (ADR 021 §1.5).
    case 'token-not-in-header':
    case 'form-body-too-large':
      return 'invalid-input';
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
// it), named by its status: the statuses the realm's routes answer a caller's
// request with, and `unavailable` for any other, since a status this map
// doesn't name is one the realm didn't choose for the caller.
function codeOfStatus(status: number): RealmRefusalCode {
  switch (status) {
    case 400:
    case 413:
    case 415:
    case 422:
      return 'invalid-input';
    case 401:
      return 'authentication-required';
    case 403:
      return 'forbidden';
    case 404:
      return 'not-found';
    case 409:
    case 412:
      return 'version-conflict';
    case 429:
      return 'rate-limited';
    default:
      return 'unavailable';
  }
}
