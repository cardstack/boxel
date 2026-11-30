import type Koa from 'koa';
import type { CreateRoutesArgs } from '../routes.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import {
  connect,
  connectableHostURL,
  type ConnectRefusal,
} from '../lib/connect-sessions.ts';
import {
  SecureSessionError,
  secureSessionClient,
} from '../lib/secure-session.ts';
import {
  readAttributes,
  requireSecureOrigin,
  secureSessionHandler,
  sendJSON,
} from './handle-secure-session.ts';

const CONNECT_SESSION_TYPE = 'connect-session';

const REFUSALS: Record<ConnectRefusal, string> = {
  'insecure-page': 'a site connects only over https',
  'no-host-url': 'this page is not on a host URL of any realm',
  'not-at-root':
    'visitors can connect only on a host URL at the root of its host',
  'connect-off': 'this site has not turned Connect on',
};

// POST /_secure-session/connect-session: the secure window, signed in, asks
// for a connect session for the host URL a site's page is on (ADR 052 §1.4).
//
//   { "data": { "type": "connect-session",
//               "attributes": { "page": "<absolute page URL>" } } }
//
// Answered only for the secure origin, and only for a window's live secure
// session: 201 with `token`, `realmURL`, `connectionId` and `expiresAt`, or
// 403 `connect-not-allowed` when the page's host URL may not be connected on.
export function handleMintConnectSession(args: CreateRoutesArgs) {
  return secureSessionHandler(async (ctxt: Koa.Context) => {
    requireSecureOrigin(ctxt, args.secureOriginURL);
    let token = ctxt.state.token as RealmServerTokenClaim | undefined;
    if (
      !token?.user ||
      (await secureSessionClient(args.dbAdapter, token)) !== 'window'
    ) {
      throw new SecureSessionError(
        401,
        'signed-out',
        'this session is signed out',
      );
    }
    let attributes = await readAttributes(ctxt, CONNECT_SESSION_TYPE);
    let page: URL;
    try {
      if (typeof attributes.page !== 'string') {
        throw new Error('page is not a string');
      }
      page = new URL(attributes.page);
    } catch {
      throw new SecureSessionError(
        400,
        'bad-request',
        'page is an absolute URL',
      );
    }
    let hostURL = await connectableHostURL(
      args.dbAdapter,
      args.hostURLResolver,
      page,
      new URL(args.serverURL),
    );
    if ('refused' in hostURL) {
      throw new SecureSessionError(
        403,
        'connect-not-allowed',
        REFUSALS[hostURL.refused],
      );
    }
    let session = await connect(
      {
        dbAdapter: args.dbAdapter,
        realmSecretSeed: args.realmSecretSeed,
        serverURL: args.serverURL,
        matrixServerName: args.matrixClient.serverName,
      },
      token.user,
      hostURL.ok,
    );
    if (!session) {
      throw new SecureSessionError(
        403,
        'connect-not-allowed',
        REFUSALS['connect-off'],
      );
    }
    await sendJSON(ctxt, 201, {
      data: { type: CONNECT_SESSION_TYPE, attributes: session },
    });
  });
}
