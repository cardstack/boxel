// `POST /_server-session` `{ access_token, matrix_server_name?, lifetime? }`:
// the codec `serve` runs `createServerSession`
// (`realm-procedures/procedures/create-server-session.ts`) with. A session
// is answered `201` with its token in the `Authorization` header.

import { CLIENT_IP_HEADER, SupportedMimeType } from '@cardstack/runtime-common';
import type {
  AnonymousRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  CreateServerSessionInput,
  ServerSessionOutcome,
} from '../realm-procedures/procedures/create-server-session.ts';

export const serverSessionCodec: ServeCodec<
  CreateServerSessionInput,
  ServerSessionOutcome,
  UserRequester | AnonymousRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let address = ctxt.req.headers[CLIENT_IP_HEADER];
    return {
      body: await (await fetchRequestFromContext(ctxt)).text(),
      ...(typeof address === 'string' ? { clientAddress: address } : {}),
    };
  },
  async encode(ctxt, outcome) {
    await setContextResponse(ctxt, responseFor(outcome));
  },
};

function responseFor(outcome: ServerSessionOutcome): Response {
  switch (outcome.kind) {
    case 'session':
      return new Response(null, {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
          Authorization: outcome.jwt,
          'Access-Control-Expose-Headers': 'Authorization',
        },
      });
    case 'bad-request':
      // The errors are a JSON document within the JSON document, as clients
      // have always read them.
      return new Response(
        JSON.stringify({
          errors: JSON.stringify({ errors: [outcome.message] }),
        }),
        {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'content-type': SupportedMimeType.Session },
        },
      );
    case 'no-account':
      return new Response(JSON.stringify({ errors: [outcome.message] }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    case 'too-many-setups':
      return new Response(
        JSON.stringify({
          errors: [
            {
              status: '429',
              code: 'rate-limited',
              detail: outcome.message,
              meta: { retryAfterMs: outcome.retryAfterMs },
            },
          ],
        }),
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {
            'content-type': SupportedMimeType.Session,
            'Retry-After': String(Math.ceil(outcome.retryAfterMs / 1000)),
          },
        },
      );
    case 'address-unknown':
      return new Response(
        JSON.stringify({
          errors: [
            { status: '403', code: 'unknown-address', detail: outcome.message },
          ],
        }),
        {
          status: 403,
          statusText: 'Forbidden',
          headers: { 'content-type': SupportedMimeType.Session },
        },
      );
    case 'setup-limit-unavailable':
      return new Response(
        JSON.stringify({
          errors: [
            {
              status: '503',
              code: 'rate-limit-unavailable',
              detail: outcome.message,
            },
          ],
        }),
        {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'content-type': SupportedMimeType.Session },
        },
      );
  }
}
