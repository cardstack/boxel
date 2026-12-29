// `runCommand`: a host command, run in a prerender tab as the caller, as a
// procedure. The work of `POST /_run-command`, whose adapter is the route's
// codec (`handlers/handle-run-command.ts`).
//
// The web tier drives the prerenderer directly and answers with the
// command's result, as the prerender routes do, so a slow command doesn't
// hold a worker that indexing needs. What keeps a command that writes a card
// from deadlocking against indexing is the deferred write path a prerender
// tab gets (`DURING_PRERENDER_HEADER`).
//
// The command's tab holds a session for the realm the command runs against
// and for each realm the caller names, and for no other realm the user can
// reach (`prepareRunCommand`). It runs code the caller chose, so for an
// OAuth caller it holds tab tokens its grant bounds
// (`runtime-common/oauth-tab-token.ts`), never the user's sessions (ADR 021
// §1.5).
//
// The procedure admits nobody itself: the realm server's Clear does, as the
// descriptor below asks (`clear.ts`). A command may write, so an OAuth
// caller whose scopes don't allow writing is refused there.

import * as Sentry from '@sentry/node';
import type { RunCommandResponse } from '@cardstack/runtime-common';
import { userInitiatedPriority } from '@cardstack/runtime-common/queue';
import { prepareRunCommand } from '@cardstack/runtime-common/run-command-request';
import type { CreatePrerenderAuth } from '@cardstack/runtime-common/tasks/index';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

export interface RunCommandInput {
  // The realm the command runs against.
  realmURL: string;
  // The command's module specifier.
  command: string;
  commandInput: Parameters<typeof prepareRunCommand>[0]['commandInput'];
  // Further realms the command reads or writes; null for none.
  realms: string[] | null;
}

// What the procedure reads: the prerenderer (unset, the server runs no
// command), the database and homeserver name the command's permissions are
// read with, what mints the tab's credentials, and the OAuth resource an
// OAuth caller's tab tokens name.
type Reads = Pick<
  RealmServerDeps,
  | 'prerenderer'
  | 'dbAdapter'
  | 'matrixServerName'
  | 'createPrerenderAuth'
  | 'createOAuthTabAuth'
  | 'oauthResource'
>;

// The call names nothing but its caller, who must be a user; a command may
// write, so it is asked at write. The connector never runs a command.
export const runCommandDescriptor = {
  name: 'runCommand',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const runCommand: ServerProcedure<
  RunCommandInput,
  RunCommandResponse,
  'user',
  Reads
> = defineProcedure(runCommandDescriptor, runCommandRun);

async function runCommandRun(
  input: RunCommandInput,
  clearance: ServerClearance<UserRequester>,
  reads: Reads,
): Promise<RunCommandResponse> {
  let { prerenderer, dbAdapter, matrixServerName } = reads;
  if (!prerenderer) {
    throw new ProcedureFailure(
      500,
      'Prerenderer is not configured on this realm server',
    );
  }
  let { requester } = clearance;
  let createPrerenderAuth = tabAuthFor(requester, reads);
  try {
    let outcome = await prepareRunCommand({
      dbAdapter,
      matrixServerName,
      createPrerenderAuth,
      realmURL: input.realmURL,
      runAs: requester.bearer,
      command: input.command,
      commandInput: input.commandInput,
      realms: input.realms,
    });
    if (!outcome.ok) {
      // A rejected invocation is the command's result, not a transport
      // failure: the caller asked a well-formed question and the answer is
      // that it can't run. Reporting it in the result is what lets a
      // composing command handle it, and logging it keeps a rejection
      // legible server-side, since a 201 leaves no other trace.
      console.error(`run-command rejected: ${outcome.error}`, outcome.context);
      return { status: 'error', error: outcome.error };
    }
    return await prerenderer.runCommand({
      userId: outcome.prepared.userId,
      auth: outcome.prepared.auth,
      command: outcome.prepared.command,
      commandInput: outcome.prepared.commandInput,
      priority: userInitiatedPriority,
    });
  } catch (error) {
    // The prerenderer's own errors quote the internal manager endpoint and
    // its raw response body, so the message stays server-side. Sentry is the
    // alerting path for this, so an outage that breaks every invocation is
    // visible beyond the logs.
    console.error('Failed to run command:', error);
    Sentry.captureException(error);
    throw new ProcedureFailure(500, 'Run command failed');
  }
}

// What mints the credentials the command's tab holds: the user's command
// sessions, or for an OAuth caller tab tokens for the same realms, held to
// what its grant's scopes allow. Clear admitted an OAuth caller at write, so
// its ceiling is `write`.
function tabAuthFor(
  requester: UserRequester,
  { createPrerenderAuth, createOAuthTabAuth, oauthResource }: Reads,
): CreatePrerenderAuth {
  let { oauth } = requester;
  if (!oauth) {
    return createPrerenderAuth;
  }
  let permissionCeiling = requester.limits.ceiling;
  let grantId = oauth.grant?.id;
  if (!oauthResource || !permissionCeiling || !grantId) {
    throw new Error(
      'an OAuth caller ran a command without the resource, ceiling and grant its tab tokens are minted with',
    );
  }
  return (userId, permissions) =>
    createOAuthTabAuth({
      userId,
      permissions,
      grantId,
      resource: oauthResource.id,
      scopes: oauth.scopes,
      purpose: 'run-command',
      permissionCeiling,
    });
}
