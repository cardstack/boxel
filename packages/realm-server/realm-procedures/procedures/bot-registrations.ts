// The caller's bot registrations, as procedures: registering the caller as a
// bot (`POST /_bot-registration`), listing their registrations (`GET
// /_bot-registrations`) and removing one (`DELETE /_bot-registration`). A
// user registers only themselves, and removes only their own registration.
//
// The realm server's Clear admits the caller, a user with a session of their
// own; the work checks that they have a Boxel account before it reads what
// the call sent.

import { dbExpression, param, query, uuidv4 } from '@cardstack/runtime-common';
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
  documentJSON,
  refuseWithoutAccount,
  type RequestDocument,
} from './bot-and-webhook-checks.ts';

export interface BotRegistration {
  id: string;
  username: string;
  createdAt: unknown;
}

type Host = Pick<RealmServerDeps, 'dbAdapter'>;

// Registering and unregistering change the caller's account, which the
// connector never does.
export const registerBotDescriptor = {
  name: 'registerBot',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const listBotRegistrationsDescriptor = {
  name: 'listBotRegistrations',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

export const unregisterBotDescriptor = {
  name: 'unregisterBot',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

// The request body, which names the user to register: the caller.
export const registerBot: ServerProcedure<
  { body: RequestDocument },
  BotRegistration,
  'user',
  Host
> = defineProcedure(
  registerBotDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<BotRegistration | Refusal> => {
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
      assertIsBotRegistrationJSON(json);
    } catch (e: any) {
      return invalidInput(
        requester,
        `Request body is not valid JSON-API - ${e.message}`,
      );
    }

    let username = json.data.attributes.username.trim();
    if (!username) {
      return invalidInput(requester, 'username is required');
    }
    if (username !== requester.bearer) {
      return forbidden(requester, 'username must match authenticated user');
    }

    let rows;
    try {
      rows = await query(dbAdapter, [
        `INSERT INTO bot_registrations`,
        `(id, username, created_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(username),
        `,`,
        dbExpression({ pg: 'NOW()', sqlite: 'CURRENT_TIMESTAMP' }),
        `) `,
        `RETURNING id, username, created_at`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to register bot');
    }
    let row = rows[0];
    if (!row) {
      throw new ProcedureFailure(500, 'failed to register bot');
    }
    return botRegistration(row);
  },
);

export const listBotRegistrations: ServerProcedure<
  Record<string, never>,
  BotRegistration[],
  'user',
  Host
> = defineProcedure(
  listBotRegistrationsDescriptor,
  async (
    _input,
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<BotRegistration[] | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let rows;
    try {
      rows = await query(dbAdapter, [
        `SELECT br.id, br.username, br.created_at`,
        `FROM bot_registrations br`,
        `WHERE br.username = `,
        param(requester.bearer),
        `ORDER BY br.created_at ASC`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to fetch bot registrations');
    }
    return rows.map(botRegistration);
  },
);

// The request body names the registration by its `data.id`. Removing a
// registration that does not exist succeeds.
export const unregisterBot: ServerProcedure<
  { body: RequestDocument },
  void,
  'user',
  Host
> = defineProcedure(
  unregisterBotDescriptor,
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
    let botRegistrationId = document.json?.data?.id;
    if (typeof botRegistrationId !== 'string' || !botRegistrationId.trim()) {
      return invalidInput(requester, 'botRegistrationId is required');
    }

    let registrationRows;
    try {
      registrationRows = await query(dbAdapter, [
        `SELECT username FROM bot_registrations WHERE id = `,
        param(botRegistrationId),
        ` LIMIT 1`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to lookup bot registration');
    }
    let registrationUsername = registrationRows[0]?.username;
    if (registrationUsername && registrationUsername !== requester.bearer) {
      return forbidden(
        requester,
        'bot registration belongs to a different user',
      );
    }

    try {
      await query(dbAdapter, [
        `DELETE FROM bot_registrations WHERE id = `,
        param(botRegistrationId),
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to unregister bot');
    }
  },
);

function botRegistration(row: Record<string, any>): BotRegistration {
  return {
    id: row.id,
    username: row.username,
    createdAt: row.created_at,
  };
}

interface BotRegistrationJSON {
  data: {
    type: 'bot-registration';
    attributes: {
      username: string;
    };
  };
}

function assertIsBotRegistrationJSON(
  json: any,
): asserts json is BotRegistrationJSON {
  if (typeof json !== 'object' || json === null) {
    throw new Error(`json must be an object`);
  }
  if (typeof json.data !== 'object' || json.data === null) {
    throw new Error(`data must be an object`);
  }
  if (json.data.type !== 'bot-registration') {
    throw new Error(`data.type must be 'bot-registration'`);
  }
  if (
    typeof json.data.attributes !== 'object' ||
    json.data.attributes === null
  ) {
    throw new Error(`data.attributes must be an object`);
  }
  if (typeof json.data.attributes.username !== 'string') {
    throw new Error(`data.attributes.username must be a string`);
  }
}
