import { CLIENT_IP_HEADER } from '@cardstack/runtime-common';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
  setContextResponse,
} from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { AdmittedRequester } from '../realm-procedures/procedure.ts';
import {
  MAX_TELEMETRY_BODY_BYTES,
  type ClientTelemetryInput,
  type ClientTelemetryOutcome,
} from '../realm-procedures/procedures/client-telemetry.ts';

// `POST /_client-telemetry`: the codec `serve` runs `recordClientTelemetry`
// with, once `identifiesTelemetrySender` has identified the sender. An
// accepted beacon is answered 204 with no body, and each refusal with the
// status and words the client has always been sent.
export const clientTelemetryCodec: ServeCodec<
  ClientTelemetryInput,
  ClientTelemetryOutcome,
  AdmittedRequester<'user-or-anonymous'>
> = {
  target: callerTarget,
  async input(ctxt) {
    return {
      declaredLength: ctxt.req.headers['content-length'],
      readBody: async () => (await fetchRequestFromContext(ctxt)).text(),
      clientAddress: String(ctxt.req.headers[CLIENT_IP_HEADER] ?? ''),
    };
  },
  async encode(ctxt, outcome) {
    if ('accepted' in outcome) {
      await setContextResponse(ctxt, new Response(null, { status: 204 }));
      return;
    }
    switch (outcome.refused) {
      case 'length-required':
        await sendResponseForError(
          ctxt,
          411,
          'Length Required',
          'Telemetry payload must declare a Content-Length',
        );
        return;
      case 'too-large':
        await sendResponseForError(
          ctxt,
          413,
          'Payload Too Large',
          `Telemetry payload exceeds maximum allowed size (${MAX_TELEMETRY_BODY_BYTES} bytes)`,
        );
        return;
      case 'invalid':
        await sendResponseForBadRequest(ctxt, outcome.message);
        return;
      case 'rate-limited':
        ctxt.set('Retry-After', String(outcome.retryAfterSeconds));
        await sendResponseForError(
          ctxt,
          429,
          'Too Many Requests',
          'Too many telemetry events',
        );
        return;
      case 'rate-limit-unavailable':
        await sendResponseForError(
          ctxt,
          503,
          'Service Unavailable',
          'Telemetry rate limit unavailable',
        );
        return;
    }
  },
};
