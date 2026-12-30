// The commands of the caller's bot registrations, as procedures: adding one
// (`POST /_bot-commands`), listing them (`GET /_bot-commands`) and deleting
// one (`DELETE /_bot-commands`). A user adds commands only to their own
// registrations, and deletes only their own commands.
//
// The realm server's Clear admits the caller, a user with a session of their
// own; the work checks that they have a Boxel account before it reads what
// the call sent.

import { validate as uuidValidate } from 'uuid';
import {
  assertIsBotCommandFilter,
  dbExpression,
  param,
  query,
  uuidv4,
  type BotCommandFilter,
  type PgPrimitive,
} from '@cardstack/runtime-common';
import { parseNamedRealms } from '@cardstack/runtime-common/run-command-request';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { forbidden, invalidInput, notFound } from '../work-refusals.ts';
import {
  documentJSON,
  refuseWithoutAccount,
  type RequestDocument,
} from './bot-and-webhook-checks.ts';

export interface BotCommand {
  id: string;
  botId: string;
  command: string;
  filter: unknown;
  realms: string[] | null;
  createdAt: unknown;
}

type Host = Pick<RealmServerDeps, 'dbAdapter'>;

// Adding and deleting a command change the caller's account, which the
// connector never does.
export const addBotCommandDescriptor = {
  name: 'addBotCommand',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const listBotCommandsDescriptor = {
  name: 'listBotCommands',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

export const deleteBotCommandDescriptor = {
  name: 'deleteBotCommand',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const addBotCommand: ServerProcedure<
  { body: RequestDocument },
  BotCommand,
  'user',
  Host
> = defineProcedure(
  addBotCommandDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<BotCommand | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let document = documentJSON(requester, body);
    if (isRefusal(document)) {
      return document;
    }
    let { json } = document;
    try {
      assertIsBotCommandJSON(json);
    } catch (e: any) {
      return invalidInput(
        requester,
        `Request body is not valid JSON-API - ${e.message}`,
      );
    }

    let botId = json.data.attributes.botId.trim();
    if (!botId) {
      return invalidInput(requester, 'botId is required');
    }
    if (!uuidValidate(botId)) {
      return invalidInput(requester, 'botId must be a UUID');
    }

    let command = json.data.attributes.command.trim();

    let filter = json.data.attributes.filter;
    if (filter == null) {
      return invalidInput(requester, 'filter is required');
    }
    if (!command) {
      return invalidInput(requester, 'command is required');
    }
    try {
      assertIsBotCommandFilter(filter);
    } catch (e: any) {
      return invalidInput(requester, e.message);
    }

    let parsedRealms = parseNamedRealms(json.data.attributes.realms);
    if (!parsedRealms.ok) {
      return invalidInput(requester, parsedRealms.error);
    }
    let { realms } = parsedRealms;

    let registrationRows;
    try {
      registrationRows = await query(dbAdapter, [
        `SELECT username FROM bot_registrations WHERE id = `,
        param(botId),
        ` LIMIT 1`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to lookup bot registration');
    }
    let registrationUsername = registrationRows[0]?.username;
    if (!registrationUsername) {
      return notFound(requester, 'bot registration is not found');
    }
    if (registrationUsername !== requester.bearer) {
      return forbidden(
        requester,
        'bot registration belongs to a different user',
      );
    }

    let rows;
    try {
      rows = await query(dbAdapter, [
        `INSERT INTO bot_commands`,
        `(id, bot_id, command, command_filter, realms, created_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(botId),
        `,`,
        param(command),
        `,`,
        param(filter as unknown as PgPrimitive),
        `,`,
        realms !== null ? param(realms as unknown as PgPrimitive) : `NULL`,
        `,`,
        dbExpression({ pg: 'NOW()', sqlite: 'CURRENT_TIMESTAMP' }),
        `) `,
        `RETURNING id, bot_id, command, command_filter, realms, created_at`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to add bot command');
    }
    let row = rows[0];
    if (!row) {
      throw new ProcedureFailure(500, 'failed to add bot command');
    }
    return botCommand(row);
  },
);

// `botId`, the query parameter as sent, narrows the list to one
// registration's commands. Only a single value counts; a blank one lists
// every command.
export const listBotCommands: ServerProcedure<
  { botId: unknown },
  BotCommand[],
  'user',
  Host
> = defineProcedure(
  listBotCommandsDescriptor,
  async (
    { botId: botIdParam },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<BotCommand[] | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let botId = typeof botIdParam === 'string' ? botIdParam.trim() : undefined;
    if (botId && !uuidValidate(botId)) {
      return invalidInput(requester, 'botId must be a UUID');
    }

    let rows;
    try {
      rows = await query(dbAdapter, [
        `SELECT bc.id, bc.bot_id, bc.command, bc.command_filter, bc.realms, bc.created_at`,
        `FROM bot_commands bc`,
        `JOIN bot_registrations br ON br.id = bc.bot_id`,
        `WHERE br.username = `,
        param(requester.bearer),
        botId ? ` AND bc.bot_id = ` : ``,
        botId ? param(botId) : ``,
        ` ORDER BY bc.created_at ASC`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to fetch bot commands');
    }
    return rows.map(botCommand);
  },
);

// The request body names the command by its `data.id`.
export const deleteBotCommand: ServerProcedure<
  { body: RequestDocument },
  void,
  'user',
  Host
> = defineProcedure(
  deleteBotCommandDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<void | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let document = documentJSON(requester, body);
    if (isRefusal(document)) {
      return document;
    }
    let botCommandId = document.json?.data?.id;
    if (typeof botCommandId !== 'string' || !botCommandId.trim()) {
      return invalidInput(requester, 'botCommandId is required');
    }
    if (!uuidValidate(botCommandId)) {
      return invalidInput(requester, 'botCommandId must be a UUID');
    }

    let commandRows;
    try {
      commandRows = await query(dbAdapter, [
        `SELECT br.username FROM bot_commands bc`,
        `JOIN bot_registrations br ON br.id = bc.bot_id`,
        `WHERE bc.id = `,
        param(botCommandId),
        ` LIMIT 1`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to lookup bot command');
    }
    let commandUsername = commandRows[0]?.username;
    if (!commandUsername) {
      return notFound(requester, 'bot command is not found');
    }
    if (commandUsername !== requester.bearer) {
      return forbidden(requester, 'bot command belongs to a different user');
    }

    try {
      await query(dbAdapter, [
        `DELETE FROM bot_commands WHERE id = `,
        param(botCommandId),
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to delete bot command');
    }
  },
);

function botCommand(row: Record<string, any>): BotCommand {
  return {
    id: row.id,
    botId: row.bot_id,
    command: row.command,
    filter: row.command_filter,
    realms: row.realms ?? null,
    createdAt: row.created_at,
  };
}

interface BotCommandJSON {
  data: {
    type: 'bot-command';
    attributes: {
      botId: string;
      command: string;
      filter: BotCommandFilter;
      // Realms the command's runs hold a session for besides the realm each
      // trigger names, each held to the bot registration owner's permissions
      // there.
      realms?: string[] | null;
    };
  };
}

function assertIsBotCommandJSON(json: any): asserts json is BotCommandJSON {
  if (typeof json !== 'object' || json === null) {
    throw new Error(`json must be an object`);
  }
  if (typeof json.data !== 'object' || json.data === null) {
    throw new Error(`data must be an object`);
  }
  if (json.data.type !== 'bot-command') {
    throw new Error(`data.type must be 'bot-command'`);
  }
  if (
    typeof json.data.attributes !== 'object' ||
    json.data.attributes === null
  ) {
    throw new Error(`data.attributes must be an object`);
  }
  if (typeof json.data.attributes.botId !== 'string') {
    throw new Error(`data.attributes.botId must be a string`);
  }
  if (typeof json.data.attributes.command !== 'string') {
    throw new Error(`data.attributes.command must be a string`);
  }
  if (
    'filter' in json.data.attributes &&
    json.data.attributes.filter !== null &&
    typeof json.data.attributes.filter !== 'object'
  ) {
    throw new Error(`data.attributes.filter must be an object`);
  }
  if (!('filter' in json.data.attributes)) {
    throw new Error(`data.attributes.filter is required`);
  }
}
