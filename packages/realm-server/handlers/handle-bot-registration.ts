import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { RequestDocument } from '../realm-procedures/procedures/bot-and-webhook-checks.ts';
import type { BotRegistration } from '../realm-procedures/procedures/bot-registrations.ts';
import {
  readRequestDocument,
  sendJSONAPIData,
  sendNoContent,
} from './webhook-request-checks.ts';

// The codecs of the bot registration routes, over the procedures in
// `realm-procedures/procedures/bot-registrations.ts`.

function botRegistrationResource(registration: BotRegistration) {
  return {
    type: 'bot-registration',
    id: registration.id,
    attributes: {
      username: registration.username,
      createdAt: registration.createdAt,
    },
  };
}

export const registerBotCodec: ServeCodec<
  { body: RequestDocument },
  BotRegistration,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt, registration) =>
    sendJSONAPIData(ctxt, 201, botRegistrationResource(registration)),
};

export const listBotRegistrationsCodec: ServeCodec<
  Record<string, never>,
  BotRegistration[],
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  encode: (ctxt, registrations) =>
    sendJSONAPIData(ctxt, 200, registrations.map(botRegistrationResource)),
};

export const unregisterBotCodec: ServeCodec<
  { body: RequestDocument },
  void,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt) => sendNoContent(ctxt),
};
