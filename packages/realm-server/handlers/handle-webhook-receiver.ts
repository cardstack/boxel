import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  WebhookDeliveryInput,
  WebhookDeliveryOutcome,
} from '../realm-procedures/procedures/webhook-delivery.ts';

// `POST /_webhooks/:webhookPath`: the codec `serve` runs
// `receiveWebhookDelivery` with, once `incomingWebhookAuthorization` has
// checked the delivery's signature over its body by the webhook's signing
// secret. A delivery the sender should make again is answered 500.
export const webhookDeliveryCodec: ServeCodec<
  WebhookDeliveryInput,
  WebhookDeliveryOutcome,
  ServiceRequester
> = {
  target: serverTarget,
  input: async (ctxt) => ({
    body: await (await fetchRequestFromContext(ctxt)).text(),
    headers: ctxt.req.headers,
  }),
  encode: async (ctxt, outcome) => {
    switch (outcome.kind) {
      case 'commands-unreadable':
        await sendResponseForSystemError(
          ctxt,
          'failed to lookup webhook commands',
        );
        return;
      case 'redeliver':
        await setContextResponse(
          ctxt,
          Response.json(
            { status: 'error', message: outcome.message },
            { status: 500 },
          ),
        );
        return;
      case 'received':
        await setContextResponse(
          ctxt,
          Response.json({
            status: 'received',
            commandsExecuted: outcome.commandsExecuted,
            automationRunsStarted: outcome.automationRunsStarted,
          }),
        );
        return;
    }
  },
};
