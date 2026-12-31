import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { RequestDocument } from '../realm-procedures/procedures/bot-and-webhook-checks.ts';
import type { BotCommand } from '../realm-procedures/procedures/bot-commands.ts';
import {
  readRequestDocument,
  sendJSONAPIData,
  sendNoContent,
} from './webhook-request-checks.ts';

// The codecs of the bot command routes, over the procedures in
// `realm-procedures/procedures/bot-commands.ts`.

function botCommandResource(command: BotCommand) {
  return {
    type: 'bot-command',
    id: command.id,
    attributes: {
      botId: command.botId,
      command: command.command,
      filter: command.filter,
      realms: command.realms,
      createdAt: command.createdAt,
    },
  };
}

export const addBotCommandCodec: ServeCodec<
  { body: RequestDocument },
  BotCommand,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt, command) =>
    sendJSONAPIData(ctxt, 201, botCommandResource(command)),
};

export const listBotCommandsCodec: ServeCodec<
  { botId: unknown },
  BotCommand[],
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ botId: ctxt.request.query.botId }),
  encode: (ctxt, commands) =>
    sendJSONAPIData(ctxt, 200, commands.map(botCommandResource)),
};

export const deleteBotCommandCodec: ServeCodec<
  { body: RequestDocument },
  void,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ body: await readRequestDocument(ctxt) }),
  encode: (ctxt) => sendNoContent(ctxt),
};
