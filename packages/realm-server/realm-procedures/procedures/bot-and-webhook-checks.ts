// The checks the bot and webhook procedures share (`bot-registrations.ts`,
// `bot-commands.ts`, `incoming-webhooks.ts`, `webhook-commands.ts`). Each
// returns a refusal as a value, worded as the routes have always worded it,
// or throws a `ProcedureFailure` where the database can't be read.
//
// Every one of these procedures first checks that the caller has a Boxel
// account, and only then reads what the call sent. So the codecs hand the
// work the body and query values as they came (`RequestDocument`), and the
// work validates them after the account check.

import { validate as uuidValidate } from 'uuid';
import { param, query } from '@cardstack/runtime-common';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { ProcedureFailure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RealmServerDeps } from '../server.ts';
import { forbidden, invalidInput, notFound } from '../work-refusals.ts';

type DBAdapter = RealmServerDeps['dbAdapter'];

// A request body as the codec read it: the JSON it parsed, or that it was
// no JSON at all, which the work refuses once the caller's account is known.
export type RequestDocument = { json: any } | { invalidJSON: true };

// Refuses a body that isn't JSON. The JSON stays wrapped, so nothing the
// client sent can read as a refusal (`isRefusal`).
export function documentJSON(
  requester: UserRequester,
  document: RequestDocument,
): { json: any } | Refusal {
  if ('invalidJSON' in document) {
    return invalidInput(
      requester,
      'Request body is not valid JSON-API - invalid JSON',
    );
  }
  return document;
}

// The caller has a Boxel account.
export async function refuseWithoutAccount(
  dbAdapter: DBAdapter,
  requester: UserRequester,
): Promise<Refusal | undefined> {
  if (!(await getUserByMatrixUserId(dbAdapter, requester.bearer))) {
    return notFound(requester, 'user is not found');
  }
  return undefined;
}

// An id the call names is a UUID exactly as given. It is not trimmed: these
// ids are ones the server issued, so whitespace around one means the client
// sent something other than the id. An id that is absent or empty is
// "required"; anything else that isn't a UUID, blank or not a string at
// all, "must be a UUID". `name` is how the refusal refers to the id.
export function checkUUID(
  requester: UserRequester,
  id: unknown,
  name: string,
): string | Refusal {
  if (id === undefined || id === null || id === '') {
    return invalidInput(requester, `${name} is required`);
  }
  // The id columns are Postgres uuids, so an id of any other shape would
  // fail the lookup's cast rather than match no row.
  if (typeof id !== 'string' || !uuidValidate(id)) {
    return invalidInput(requester, `${name} must be a UUID`);
  }
  return id;
}

// Whether the incoming webhook exists and, if it does, that it belongs to the
// caller: another user's webhook is refused 403. One that does not exist is
// `{ exists: false }`, which each procedure answers in its own way: a delete
// succeeds, anything else is `incomingWebhookNotFound`.
export async function incomingWebhookOwner(
  dbAdapter: DBAdapter,
  requester: UserRequester,
  incomingWebhookId: string,
): Promise<{ exists: boolean } | Refusal> {
  let webhookRows;
  try {
    webhookRows = await query(dbAdapter, [
      `SELECT username FROM incoming_webhooks WHERE id = `,
      param(incomingWebhookId),
      ` LIMIT 1`,
    ]);
  } catch (_error) {
    throw new ProcedureFailure(500, 'failed to lookup incoming webhook');
  }

  let webhookUsername = webhookRows[0]?.username;
  if (webhookUsername && webhookUsername !== requester.bearer) {
    return forbidden(requester, 'incoming webhook belongs to a different user');
  }
  return { exists: Boolean(webhookUsername) };
}

export function incomingWebhookNotFound(requester: UserRequester): Refusal {
  return notFound(requester, 'incoming webhook is not found');
}
