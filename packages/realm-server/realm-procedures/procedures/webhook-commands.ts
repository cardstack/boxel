// The commands of the caller's incoming webhooks, as procedures: adding one
// (`POST /_webhook-commands`), listing them (`GET /_webhook-commands`) and
// deleting one (`DELETE /_webhook-commands`). A user adds commands only to
// their own webhooks, and deletes only their own commands.
//
// The realm server's Clear admits the caller, a user with a session of their
// own; the work checks that they have a Boxel account before it reads what
// the call sent.

import {
  dbExpression,
  isUrlLike,
  param,
  query,
  uuidv4,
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
import { forbidden, invalidInput } from '../work-refusals.ts';
import {
  checkUUID,
  documentJSON,
  incomingWebhookNotFound,
  incomingWebhookOwner,
  refuseWithoutAccount,
  type RequestDocument,
} from './bot-and-webhook-checks.ts';

export interface WebhookCommand {
  id: string;
  incomingWebhookId: string;
  command: string;
  filter: unknown;
  realms: string[] | null;
  createdAt: unknown;
  updatedAt: unknown;
}

type Host = Pick<RealmServerDeps, 'dbAdapter'>;

// Adding and deleting a command change the caller's account, which the
// connector never does.
export const addWebhookCommandDescriptor = {
  name: 'addWebhookCommand',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const listWebhookCommandsDescriptor = {
  name: 'listWebhookCommands',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

export const deleteWebhookCommandDescriptor = {
  name: 'deleteWebhookCommand',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const addWebhookCommand: ServerProcedure<
  { body: RequestDocument },
  WebhookCommand,
  'user',
  Host
> = defineProcedure(
  addWebhookCommandDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<WebhookCommand | Refusal> => {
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
      assertIsWebhookCommandJSON(json);
    } catch (e: any) {
      return invalidInput(
        requester,
        `Request body is not valid JSON-API - ${e.message}`,
      );
    }

    let incomingWebhookId = checkUUID(
      requester,
      json.data.attributes.incomingWebhookId,
      'incomingWebhookId',
    );
    if (isRefusal(incomingWebhookId)) {
      return incomingWebhookId;
    }

    let command = json.data.attributes.command.trim();
    if (!command) {
      return invalidInput(requester, 'command is required');
    }
    if (!isUrlLike(command)) {
      return invalidInput(requester, 'command must be a URL');
    }

    let filter = json.data.attributes.filter ?? null;

    let parsedRealms = parseNamedRealms(json.data.attributes.realms);
    if (!parsedRealms.ok) {
      return invalidInput(requester, parsedRealms.error);
    }
    let { realms } = parsedRealms;

    let owner = await incomingWebhookOwner(
      dbAdapter,
      requester,
      incomingWebhookId,
    );
    if (isRefusal(owner)) {
      return owner;
    }
    if (!owner.exists) {
      return incomingWebhookNotFound(requester);
    }

    let rows;
    try {
      rows = await query(dbAdapter, [
        `INSERT INTO webhook_commands`,
        `(id, incoming_webhook_id, command, command_filter, realms, created_at, updated_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(incomingWebhookId),
        `,`,
        param(command),
        `,`,
        filter !== null ? param(filter as unknown as PgPrimitive) : `NULL`,
        `,`,
        realms !== null ? param(realms as unknown as PgPrimitive) : `NULL`,
        `,`,
        dbExpression({ pg: 'NOW()', sqlite: 'CURRENT_TIMESTAMP' }),
        `,`,
        dbExpression({ pg: 'NOW()', sqlite: 'CURRENT_TIMESTAMP' }),
        `) `,
        `RETURNING id, incoming_webhook_id, command, command_filter, realms, created_at, updated_at`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to add webhook command');
    }
    let row = rows[0];
    if (!row) {
      throw new ProcedureFailure(500, 'failed to add webhook command');
    }
    return webhookCommand(row);
  },
);

// `incomingWebhookId`, the query parameter as sent, narrows the list to one
// webhook's commands. An empty one lists every command, the same as leaving
// it out. Any other value, a repeated parameter included, is an id, checked
// as every call checks one.
export const listWebhookCommands: ServerProcedure<
  { incomingWebhookId: unknown },
  WebhookCommand[],
  'user',
  Host
> = defineProcedure(
  listWebhookCommandsDescriptor,
  async (
    { incomingWebhookId: webhookIdParam },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<WebhookCommand[] | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let incomingWebhookId: string | undefined;
    if (webhookIdParam !== undefined && webhookIdParam !== '') {
      let checked = checkUUID(requester, webhookIdParam, 'incomingWebhookId');
      if (isRefusal(checked)) {
        return checked;
      }
      incomingWebhookId = checked;
    }

    let rows;
    try {
      rows = await query(dbAdapter, [
        `SELECT wc.id, wc.incoming_webhook_id, wc.command, wc.command_filter, wc.realms, wc.created_at, wc.updated_at`,
        `FROM webhook_commands wc`,
        `JOIN incoming_webhooks iw ON iw.id = wc.incoming_webhook_id`,
        `WHERE iw.username = `,
        param(requester.bearer),
        incomingWebhookId ? ` AND wc.incoming_webhook_id = ` : ``,
        incomingWebhookId ? param(incomingWebhookId) : ``,
        ` ORDER BY wc.created_at ASC`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to fetch webhook commands');
    }
    return rows.map(webhookCommand);
  },
);

// The request body names the command by its `data.id`. Deleting a command
// that does not exist succeeds, so a retried delete answers the same as the
// first, as deleting an incoming webhook does.
export const deleteWebhookCommand: ServerProcedure<
  { body: RequestDocument },
  void,
  'user',
  Host
> = defineProcedure(
  deleteWebhookCommandDescriptor,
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
    let webhookCommandId = checkUUID(
      requester,
      document.json?.data?.id,
      'webhookCommandId',
    );
    if (isRefusal(webhookCommandId)) {
      return webhookCommandId;
    }

    let commandRows;
    try {
      commandRows = await query(dbAdapter, [
        `SELECT iw.username FROM webhook_commands wc`,
        `JOIN incoming_webhooks iw ON iw.id = wc.incoming_webhook_id`,
        `WHERE wc.id = `,
        param(webhookCommandId),
        ` LIMIT 1`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to lookup webhook command');
    }
    let commandUsername = commandRows[0]?.username;
    if (!commandUsername) {
      return;
    }
    if (commandUsername !== requester.bearer) {
      return forbidden(
        requester,
        'webhook command belongs to a different user',
      );
    }

    try {
      // The owner is part of the delete itself, so it removes only a command
      // whose webhook still belongs to the caller.
      await query(dbAdapter, [
        `DELETE FROM webhook_commands wc USING incoming_webhooks iw`,
        ` WHERE wc.id = `,
        param(webhookCommandId),
        ` AND iw.id = wc.incoming_webhook_id AND iw.username = `,
        param(requester.bearer),
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to delete webhook command');
    }
  },
);

function webhookCommand(row: Record<string, any>): WebhookCommand {
  return {
    id: row.id,
    incomingWebhookId: row.incoming_webhook_id,
    command: row.command,
    filter: row.command_filter,
    realms: row.realms ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface WebhookCommandJSON {
  data: {
    type: 'webhook-command';
    attributes: {
      incomingWebhookId: string;
      command: string;
      filter?: Record<string, unknown> | null;
      // Realms the command's runs hold a session for besides the realm each
      // run is against, each held to the webhook owner's permissions there.
      realms?: string[] | null;
    };
  };
}

function assertIsWebhookCommandJSON(
  json: any,
): asserts json is WebhookCommandJSON {
  if (typeof json !== 'object' || json === null) {
    throw new Error(`json must be an object`);
  }
  if (typeof json.data !== 'object' || json.data === null) {
    throw new Error(`data must be an object`);
  }
  if (json.data.type !== 'webhook-command') {
    throw new Error(`data.type must be 'webhook-command'`);
  }
  if (
    typeof json.data.attributes !== 'object' ||
    json.data.attributes === null
  ) {
    throw new Error(`data.attributes must be an object`);
  }
  if (typeof json.data.attributes.incomingWebhookId !== 'string') {
    throw new Error(`data.attributes.incomingWebhookId must be a string`);
  }
  if (typeof json.data.attributes.command !== 'string') {
    throw new Error(`data.attributes.command must be a string`);
  }
  if (
    'filter' in json.data.attributes &&
    json.data.attributes.filter !== null &&
    typeof json.data.attributes.filter !== 'object'
  ) {
    throw new Error(`data.attributes.filter must be an object or null`);
  }
}
