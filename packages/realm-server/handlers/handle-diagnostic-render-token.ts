// `POST /_diagnostic-render-token` `{ card, note, realmOnly? }`: the codec
// `serve` runs `mintDiagnosticSessions`
// (`realm-procedures/procedures/mint-diagnostic-sessions.ts`) with, behind
// `operatorAuthorization` for `diagnostic-render`. A mint is answered `201`.

import { CLIENT_IP_HEADER, SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForNotFound,
  setContextResponse,
} from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  DiagnosticSessionsOutcome,
  MintDiagnosticSessionsInput,
} from '../realm-procedures/procedures/mint-diagnostic-sessions.ts';

export const diagnosticRenderTokenCodec: ServeCodec<
  MintDiagnosticSessionsInput,
  DiagnosticSessionsOutcome,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let address = ctxt.req.headers[CLIENT_IP_HEADER];
    return {
      body: await (await fetchRequestFromContext(ctxt)).text(),
      ...(typeof address === 'string' && address
        ? { clientAddress: address }
        : {}),
    };
  },
  async encode(ctxt, outcome) {
    switch (outcome.kind) {
      case 'bad-request':
        await sendResponseForBadRequest(ctxt, outcome.message);
        return;
      case 'no-realm':
        await sendResponseForNotFound(ctxt, outcome.message);
        return;
      case 'minted':
        await setContextResponse(
          ctxt,
          new Response(JSON.stringify(outcome.sessions, null, 2), {
            status: 201,
            headers: { 'content-type': SupportedMimeType.JSON },
          }),
        );
        return;
    }
  },
};
