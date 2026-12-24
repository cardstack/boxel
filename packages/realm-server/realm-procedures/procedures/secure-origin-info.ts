// `readSecureOriginInfo`: where this realm server's secure origin is, as a
// procedure. The work of `GET /_secure-origin`, which a client outside the
// browser reads to send the user there, as the CLI does to sign in: the
// origin's URL, the name of the Matrix server its accounts are on, which the
// secure origin's account creation shows usernames with, and whether its
// pages can sign a CLI profile in.
//
// Anyone may ask, signed in or not: the answer is the same for every caller.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { secureSignInConfigured } from '../../lib/secure-session.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<
  RealmServerDeps,
  | 'secureOriginURL'
  | 'matrixClient'
  | 'matrixAdminUsername'
  | 'matrixAdminPassword'
>;

export type SecureOriginInfo =
  | { url: string; matrixServerName: string; cliAuth: boolean }
  // This realm server runs without a secure origin.
  | { noSecureOrigin: true };

// The call names nothing but its caller, who may be anyone.
export const readSecureOriginInfoDescriptor: ServerDescriptor<'user-or-anonymous'> =
  {
    name: 'readSecureOriginInfo',
    level: 'read',
    target: 'caller',
    posture: { callers: 'user-or-anonymous' },
  };

export const readSecureOriginInfo: ServerProcedure<
  Record<string, never>,
  SecureOriginInfo,
  'user-or-anonymous',
  Reads
> = defineProcedure(readSecureOriginInfoDescriptor, readSecureOriginInfoRun);

async function readSecureOriginInfoRun(
  _input: Record<string, never>,
  _clearance: ServerClearance<AdmittedRequester<'user-or-anonymous'>>,
  {
    secureOriginURL,
    matrixClient,
    matrixAdminUsername,
    matrixAdminPassword,
  }: Reads,
): Promise<SecureOriginInfo> {
  if (!secureOriginURL) {
    return { noSecureOrigin: true };
  }
  return {
    url: secureOriginURL.href,
    matrixServerName: matrixClient.serverName,
    // Its `cli-auth` page signs a CLI profile in, handing the CLI a Matrix
    // login token, whenever this server can sign anyone in there. A CLI that
    // finds this false or missing signs in on the host app's own page
    // instead.
    cliAuth: secureSignInConfigured({
      matrixURL: matrixClient.matrixURL,
      matrixAdminUsername,
      matrixAdminPassword,
    }),
  };
}
