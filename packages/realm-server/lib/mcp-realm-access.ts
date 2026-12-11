// The realm server's `RealmAccess` (`@cardstack/mcp-server/src/realm-access`),
// in process: each call the connector's tools make runs through
// `executeProcedure`, cleared by the Clear of the server whose route it
// shares and served by that route's procedure (ADR 057 §1.1, ADR 056 §1.5),
// with the requester the `/mcp` controller built for the caller, so a tool and
// the route give one answer for one user. The calls served are the ones named
// below; every other call is refused `not-implemented` as a value
// (`realmAccessWith`).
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
  ClearFailed,
  executeProcedure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { ReachableRealm, Realm } from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { listDirectory } from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import { MCP_CHANNEL, type RealmServerMcpCaller } from './mcp-telemetry.ts';
import { pseudonym } from './oauth-provider/events.ts';
import type { ClearHost } from '../realm-procedures/clear.ts';
import {
  listWorkspaces,
  type ListWorkspacesHost,
} from '../realm-procedures/procedures/list-workspaces.ts';
import { realmServerProcedures } from '../realm-procedures/server.ts';

const log = logger(MCP_CHANNEL);

// What the access serves its calls with: each procedure's host, what the
// realm server's Clear asks, for the `/mcp` resource's scopes, and the realm
// this server serves that holds a URL, mounted, for a call that names one.
export type InProcessRealmAccessHost = ListWorkspacesHost &
  ClearHost & {
    realmFor(url: URL): Promise<Realm | undefined>;
  };

export function inProcessRealmAccess(
  host: InProcessRealmAccessHost,
): RealmAccess<RealmServerMcpCaller> {
  let realmServer = realmServerProcedures<
    InProcessRealmAccessHost,
    UserRequester
  >(host);
  return realmAccessWith<RealmServerMcpCaller>({
    // Through `executeProcedure` against the realm's own Clear, as the
    // directory route is cleared, so the tool and the route give one answer
    // for one user (ADR 057 §1.1). A URL no realm on this server holds is not
    // found.
    async listDirectory(input, caller) {
      let url: URL;
      try {
        url = new URL(input.url);
      } catch {
        return {
          refused: 'invalid-input',
          message: `${input.url} is not a URL`,
        };
      }
      let { requester } = caller;
      let resource = host.oauthResource;
      if (requester.kind !== 'user' || !requester.oauth || !resource) {
        throw new Error('/mcp called a realm without an OAuth caller');
      }
      try {
        let realm = await host.realmFor(url);
        // The lookup matches a realm whatever the URL's scheme, so the URL is
        // named as the realm names itself before anything reads it.
        let named = new URL(url.href);
        if (realm) {
          named.protocol = new URL(realm.url).protocol;
        }
        if (!realm || !realm.paths.inRealm(named)) {
          return {
            refused: 'not-found',
            message: `no workspace on this server holds ${input.url}`,
          };
        }
        let call = { url: named.href };
        let inRealm = realm.proceduresWith({ resourceScopes: resource.scopes });
        let executed = await executeProcedure(
          listDirectory,
          {
            requester: { ...requester, oauth: requester.oauth },
            target: call,
            input: async () => call,
            transport: 'mcp',
          },
          inRealm.clear,
          inRealm.host,
        );
        if (isRefusal(executed)) {
          return connectorRefusal(executed);
        }
        // The route answers this 404.
        if (!executed.result) {
          return {
            refused: 'not-found',
            message: `there is no directory at ${call.url}`,
          };
        }
        return executed.result;
      } catch (e: any) {
        log.error(
          `could not list a directory for user ${pseudonym(caller.oauthCaller.userId)}; the error is in Sentry`,
        );
        Sentry.captureException(e instanceof ClearFailed ? e.cause : e);
        return {
          refused: 'unavailable',
          message: 'The directory could not be listed. Try again.',
        };
      }
    },
    async listWorkspaces(_input, caller) {
      let outcome;
      try {
        // Through `executeProcedure`, as the route is served: a throw from
        // Clear or from the work is the same failure to the caller.
        outcome = await executeProcedure(
          listWorkspaces,
          {
            requester: caller.requester,
            target: { kind: 'caller' },
            input: async () => ({}),
            transport: 'mcp',
          },
          realmServer.clear,
          realmServer.host,
        );
      } catch (e: any) {
        log.error(
          `could not read the workspace list of user ${pseudonym(caller.oauthCaller.userId)}; the error is in Sentry`,
        );
        Sentry.captureException(e instanceof ClearFailed ? e.cause : e);
        return {
          refused: 'unavailable',
          message: 'Your workspace list could not be read. Try again.',
        };
      }
      if (isRefusal(outcome)) {
        return connectorRefusal(outcome);
      }
      // The route answers this 404: this server keeps no list for the user.
      if (outcome.result === undefined) {
        return {
          refused: 'not-found',
          message: 'this server keeps no workspace list for you',
        };
      }
      return {
        workspaces: outcome.result.reachableRealms.flatMap((realm) => {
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
    case 'invalid-input':
      return 'invalid-input';
    case 'not-found':
      return 'not-found';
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
