// `editWorkspaces`: adds realms to the caller's workspace list and removes
// realms from it, as a procedure. The work of `PATCH /_user-realms`, whose
// adapter (`handlers/handle-workspace-list.ts`) and any caller in the process
// run it alike. `listWorkspaces` reads the list.
//
// The list is only ever the requester's: the input names realms, never a
// user. The realm server makes the edit holding the user's account-data lock
// (`editWorkspaceList`), so it never overlaps an edit the server makes for a
// create, a delete or a permission change. The list names realms and grants
// nothing, so a realm the caller can't open may be on it.
//
// The procedure admits nobody itself: the realm server's Clear does, at
// `write`, as the descriptor below asks (`clear.ts`). Over HTTP the Boxel API
// route map refuses an OAuth token whose scopes only read before Clear sees
// it; Clear's ceiling refuses one from a caller that skips the route map.

import * as Sentry from '@sentry/node';
import { logger } from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { editWorkspaceList } from '../../lib/workspace-list.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server');

// The realms to add and to remove, each an http(s) URL, no realm in both.
export interface EditWorkspacesInput {
  add: string[];
  remove: string[];
}

// Which realms the edit actually added and removed: a realm already on the
// list isn't added again, and one that wasn't on it isn't removed.
export interface WorkspacesEdited {
  added: string[];
  removed: string[];
}

export const editWorkspacesDescriptor = {
  name: 'editWorkspaces',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'matrixClient' | 'matrixAdminUsername' | 'matrixAdminPassword'
>;

// Undefined when this server keeps no list for the caller (a user of another
// homeserver), who then writes the list themselves. That is not a refusal,
// and the route answers it 404. A list that can't be edited fails the call
// 503, worded for the caller.
export const editWorkspaces: ServerProcedure<
  EditWorkspacesInput,
  WorkspacesEdited | undefined,
  'user',
  Reads
> = defineProcedure(editWorkspacesDescriptor, editWorkspacesRun);

async function editWorkspacesRun(
  edit: EditWorkspacesInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<WorkspacesEdited | undefined> {
  let user = clearance.requester.bearer;
  try {
    return await editWorkspaceList(host, user, edit);
  } catch (e: any) {
    log.error(`could not edit ${user}'s workspace list: ${e?.message ?? e}`);
    Sentry.captureException(e);
    throw new ProcedureFailure(
      503,
      'Your workspace list could not be updated. Try again.',
    );
  }
}
