import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { RequestDocument } from '../realm-procedures/procedures/bot-and-webhook-checks.ts';
import type { WebhookCommand } from '../realm-procedures/procedures/webhook-commands.ts';
import {
  readRequestDocument,
  sendJSONAPIData,
  sendNoContent,
} from './webhook-request-checks.ts';

// The codecs of the webhook command routes, over the procedures in
// `realm-procedures/procedures/webhook-commands.ts`.

function webhookCommandResource(command: WebhookCommand) {
  return {
    type: 'webhook-command',
    id: command.id,
    attributes: {
      incomingWebhookId: command.incomingWebhookId,
      command: command.command,
      filter: command.filter,
      realms: command.realms,
      createdAt: command.createdAt,
      updatedAt: command.updatedAt,
    },
  };
}

export const addWebhookCommandCodec: ServeCodec<
  { body: RequestDocument },
  WebhookCommand,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt, command) =>
    sendJSONAPIData(ctxt, 201, webhookCommandResource(command)),
};

export const listWebhookCommandsCodec: ServeCodec<
  { incomingWebhookId: unknown },
  WebhookCommand[],
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({
    incomingWebhookId: ctxt.request.query.incomingWebhookId,
  }),
  encode: (ctxt, commands) =>
    sendJSONAPIData(ctxt, 200, commands.map(webhookCommandResource)),
};

export const deleteWebhookCommandCodec: ServeCodec<
  { body: RequestDocument },
  void,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt) => sendNoContent(ctxt),
};
