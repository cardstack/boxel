import {
  CLIENT_IP_HEADER,
  DBRateLimitStore,
  EXTENDED_SESSION_TOKEN_TTL,
  logger,
  SESSION_TOKEN_TTL,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { Utils } from '@cardstack/runtime-common/matrix-backend-authentication';
import { MatrixBackendAuthentication } from '@cardstack/runtime-common/matrix-backend-authentication';
import type Koa from 'koa';
import { createJWT } from '../utils/jwt.ts';
import {
  fetchRequestFromContext,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import {
  AccountSetupAddressUnknown,
  AccountSetupRefused,
  AccountSetupUnavailable,
  ensureSessionRoom,
  type AccountSetupLimit,
} from '../lib/session-room.ts';

const log = logger('realm-server');

export default function handleCreateSessionRequest({
  matrixClient,
  realmSecretSeed,
  dbAdapter,
  accountSetupCallerLimit,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  // Authentication is built per request, since the limit on first-time account
  // setup counts under the request's network.
  let authenticationFor = (accountSetupLimit: AccountSetupLimit) =>
    new MatrixBackendAuthentication(matrixClient, {
      badRequest: function (message: string) {
        return new Response(JSON.stringify({ errors: message }), {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'content-type': SupportedMimeType.Session },
        });
      },
      createResponse: function (
        body: BodyInit | null | undefined,
        init: ResponseInit | undefined,
      ) {
        return new Response(body, init);
      },
      createJWT: async (
        user: string,
        sessionRoom: string,
        opts?: { extendedLifetime?: boolean },
      ) =>
        createJWT(
          { user, sessionRoom },
          realmSecretSeed,
          opts?.extendedLifetime
            ? EXTENDED_SESSION_TOKEN_TTL
            : SESSION_TOKEN_TTL,
        ),
      ensureSessionRoom: async (userId: string) =>
        await ensureSessionRoom(
          { dbAdapter, matrixClient },
          userId,
          undefined,
          accountSetupLimit,
        ),
    } as Utils);

  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    try {
      let request = await fetchRequestFromContext(ctxt);
      let address = ctxt.req.headers[CLIENT_IP_HEADER];
      let response = await authenticationFor({
        store: new DBRateLimitStore(dbAdapter),
        clientAddress: typeof address === 'string' ? address : undefined,
        limit: accountSetupCallerLimit,
      }).createSession(request);
      await setContextResponse(ctxt, response);
    } catch (e: any) {
      if (e instanceof AccountSetupRefused) {
        await setContextResponse(
          ctxt,
          new Response(
            JSON.stringify({
              errors: [
                {
                  status: '429',
                  code: 'rate-limited',
                  detail: e.message,
                  meta: { retryAfterMs: e.retryAfterMs },
                },
              ],
            }),
            {
              status: 429,
              statusText: 'Too Many Requests',
              headers: {
                'content-type': SupportedMimeType.Session,
                'Retry-After': String(Math.ceil(e.retryAfterMs / 1000)),
              },
            },
          ),
        );
        return;
      }
      if (e instanceof AccountSetupAddressUnknown) {
        await setContextResponse(
          ctxt,
          new Response(
            JSON.stringify({
              errors: [
                {
                  status: '403',
                  code: 'unknown-address',
                  detail: e.message,
                },
              ],
            }),
            {
              status: 403,
              statusText: 'Forbidden',
              headers: { 'content-type': SupportedMimeType.Session },
            },
          ),
        );
        return;
      }
      if (e instanceof AccountSetupUnavailable) {
        await setContextResponse(
          ctxt,
          new Response(
            JSON.stringify({
              errors: [
                {
                  status: '503',
                  code: 'rate-limit-unavailable',
                  detail: e.message,
                },
              ],
            }),
            {
              status: 503,
              statusText: 'Service Unavailable',
              headers: { 'content-type': SupportedMimeType.Session },
            },
          ),
        );
        return;
      }
      log.error(`Exception while creating a session on realm server`, e);
      await sendResponseForSystemError(ctxt, `${e.message}: at ${e.stack}`);
    }
  };
}
