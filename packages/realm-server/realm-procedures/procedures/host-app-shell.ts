// `readHostAppShell`: the host app's page, as a procedure. The work of
// `GET /_standby`, which a prerender tab loads to boot the host app before
// it has anything to render. The page is the one `serveHostApp` answers for
// any page of the app (`handlers/serve-index.ts`).
//
// Anyone may ask, signed in or not: the page is the same for every caller.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { HostAppShell } from '../../handlers/serve-index.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<RealmServerDeps, 'hostAppShell'>;

export interface HostAppShellInput {
  // The URL the page is asked for.
  url: URL;
  // Whether the request came in on a host URL.
  onHostURL: boolean;
}

// The call names nothing but its caller, who may be anyone.
export const readHostAppShellDescriptor: ServerDescriptor<'user-or-anonymous'> =
  {
    name: 'readHostAppShell',
    level: 'read',
    target: 'caller',
    posture: { callers: 'user-or-anonymous' },
  };

export const readHostAppShell: ServerProcedure<
  HostAppShellInput,
  HostAppShell,
  'user-or-anonymous',
  Reads
> = defineProcedure(readHostAppShellDescriptor, readHostAppShellRun);

async function readHostAppShellRun(
  { url, onHostURL }: HostAppShellInput,
  _clearance: ServerClearance<AdmittedRequester<'user-or-anonymous'>>,
  { hostAppShell }: Reads,
): Promise<HostAppShell> {
  return await hostAppShell(url, onHostURL);
}
