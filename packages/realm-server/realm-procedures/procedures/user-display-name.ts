// `readUserDisplayName`: the caller's Matrix display name, as a procedure.
// The work of `GET /_user-display-name`, whose adapter
// (`handlers/handle-workspace-list.ts`) and any caller in the process run it
// alike.
//
// The name is only ever the requester's: nothing in the input names a user.
// The procedure admits nobody itself: the realm server's Clear does, at
// `read`, as the descriptor below asks (`clear.ts`), so an OAuth token whose
// scopes read no realm is refused there, before the work runs.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { readDisplayName } from '../../lib/workspace-list.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// The call names nothing but its caller.
export type ReadUserDisplayNameInput = Record<string, never>;

// The caller's display name, null when they have none.
export interface UserDisplayName {
  displayName: string | null;
}

// How a failure to read the name (the homeserver didn't answer) is worded to
// the caller and named in the log line.
export const READ_USER_DISPLAY_NAME_FAILURE = {
  answer: 'Your display name could not be read. Try again.',
  log: 'read the display name',
};

export const readUserDisplayNameDescriptor = {
  name: 'readUserDisplayName',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  'matrixClient' | 'matrixAdminUsername' | 'matrixAdminPassword'
>;

// Undefined when this server keeps no account for the caller: a user of
// another homeserver, or the Matrix admin account. That is not a refusal,
// and the route answers it 404.
export const readUserDisplayName: ServerProcedure<
  ReadUserDisplayNameInput,
  UserDisplayName | undefined,
  'user',
  Reads
> = defineProcedure(readUserDisplayNameDescriptor, readUserDisplayNameRun);

async function readUserDisplayNameRun(
  _input: ReadUserDisplayNameInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<UserDisplayName | undefined> {
  let displayName = await readDisplayName(host, clearance.requester.bearer);
  return displayName === undefined ? undefined : { displayName };
}
