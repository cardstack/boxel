import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { RequestDocument } from '../realm-procedures/procedures/bot-and-webhook-checks.ts';
import type { IncomingWebhook } from '../realm-procedures/procedures/incoming-webhooks.ts';
import {
  readRequestDocument,
  sendJSONAPIData,
  sendNoContent,
} from './webhook-request-checks.ts';

// The codecs of the incoming webhook routes, over the procedures in
// `realm-procedures/procedures/incoming-webhooks.ts`.

// A webhook as the API reports it. The signing secret appears only in the
// answer that issues it, when the webhook is created or its secret rotated.
function incomingWebhookResource({ row, signingSecret }: IncomingWebhook) {
  return {
    type: 'incoming-webhook',
    id: row.id,
    attributes: {
      username: row.username,
      webhookPath: row.webhook_path,
      verificationType: row.verification_type,
      verificationConfig: row.verification_config,
      ...(signingSecret === undefined ? {} : { signingSecret }),
      signingSecretCreatedAt: row.signing_secret_created_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  };
}

export const createIncomingWebhookCodec: ServeCodec<
  { body: RequestDocument },
  IncomingWebhook,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt, webhook) =>
    sendJSONAPIData(ctxt, 201, incomingWebhookResource(webhook)),
};

export const listIncomingWebhooksCodec: ServeCodec<
  Record<string, never>,
  IncomingWebhook[],
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  encode: (ctxt, webhooks) =>
    sendJSONAPIData(ctxt, 200, webhooks.map(incomingWebhookResource)),
};

export const deleteIncomingWebhookCodec: ServeCodec<
  { body: RequestDocument },
  void,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt) => sendNoContent(ctxt),
};

export const rotateIncomingWebhookSecretCodec: ServeCodec<
  { body: RequestDocument },
  IncomingWebhook,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt, webhook) =>
    sendJSONAPIData(ctxt, 200, incomingWebhookResource(webhook)),
};
