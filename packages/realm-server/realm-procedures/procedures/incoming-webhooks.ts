// The caller's incoming webhooks, as procedures: creating one (`POST
// /_incoming-webhooks`), listing them (`GET /_incoming-webhooks`), deleting
// one (`DELETE /_incoming-webhooks`) and rotating one's signing secret (`POST
// /_incoming-webhooks/rotate-signing-secret`). A user acts only on their own
// webhooks.
//
// The signing secret is part of the result only where it is issued, when the
// webhook is created or its secret rotated; every other read reports only
// when the current secret was issued.
//
// The realm server's Clear admits the caller, a user with a session of their
// own; the work checks that they have a Boxel account before it reads what
// the call sent.

import { randomBytes } from 'crypto';
import { param, query, uuidv4 } from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  INCOMING_WEBHOOK_ATTRIBUTE_COLUMNS,
  insertIncomingWebhook,
  rotateIncomingWebhookSecret as rotateSecret,
} from '../../lib/incoming-webhook-secrets.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { invalidInput } from '../work-refusals.ts';
import {
  checkUUID,
  documentJSON,
  incomingWebhookNotFound,
  incomingWebhookOwner,
  refuseWithoutAccount,
  type RequestDocument,
} from './bot-and-webhook-checks.ts';

const SUPPORTED_VERIFICATION_TYPES = ['HMAC_SHA256_HEADER'] as const;

// A webhook as `incoming_webhooks` records it, with its signing secret where
// the call issued one.
export interface IncomingWebhook {
  row: Record<string, any>;
  signingSecret?: string;
}

type Host = Pick<RealmServerDeps, 'dbAdapter'>;

// Creating, deleting and rotating a webhook change the caller's account and
// hand out its signing secret, which the connector never does.
export const createIncomingWebhookDescriptor = {
  name: 'createIncomingWebhook',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const listIncomingWebhooksDescriptor = {
  name: 'listIncomingWebhooks',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

export const deleteIncomingWebhookDescriptor = {
  name: 'deleteIncomingWebhook',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const rotateIncomingWebhookSecretDescriptor = {
  name: 'rotateIncomingWebhookSecret',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

function generateWebhookPath(): string {
  return `whk_${randomBytes(16).toString('hex')}`;
}

export const createIncomingWebhook: ServerProcedure<
  { body: RequestDocument },
  IncomingWebhook,
  'user',
  Host
> = defineProcedure(
  createIncomingWebhookDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<IncomingWebhook | Refusal> => {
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
      assertIsIncomingWebhookJSON(json);
    } catch (e: any) {
      return invalidInput(
        requester,
        `Request body is not valid JSON-API - ${e.message}`,
      );
    }

    let verificationType = json.data.attributes.verificationType.trim();
    if (
      !SUPPORTED_VERIFICATION_TYPES.includes(
        verificationType as (typeof SUPPORTED_VERIFICATION_TYPES)[number],
      )
    ) {
      return invalidInput(
        requester,
        `unsupported verificationType: ${verificationType}. Supported types: ${SUPPORTED_VERIFICATION_TYPES.join(', ')}`,
      );
    }

    let verificationConfig = json.data.attributes.verificationConfig;
    if (verificationType === 'HMAC_SHA256_HEADER') {
      if (
        typeof verificationConfig.header !== 'string' ||
        !verificationConfig.header.trim()
      ) {
        return invalidInput(
          requester,
          'verificationConfig.header is required for HMAC_SHA256_HEADER',
        );
      }
      if (
        typeof verificationConfig.encoding !== 'string' ||
        !['hex', 'base64'].includes(verificationConfig.encoding)
      ) {
        return invalidInput(
          requester,
          'verificationConfig.encoding must be "hex" or "base64" for HMAC_SHA256_HEADER',
        );
      }
    }

    try {
      return await insertIncomingWebhook(
        dbAdapter,
        {
          username: requester.bearer,
          webhookPath: generateWebhookPath(),
          verificationType,
          verificationConfig,
        },
        { id: uuidv4() },
      );
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to create incoming webhook');
    }
  },
);

export const listIncomingWebhooks: ServerProcedure<
  Record<string, never>,
  IncomingWebhook[],
  'user',
  Host
> = defineProcedure(
  listIncomingWebhooksDescriptor,
  async (
    _input,
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<IncomingWebhook[] | Refusal> => {
    let noAccount = await refuseWithoutAccount(dbAdapter, requester);
    if (noAccount) {
      return noAccount;
    }
    let rows;
    try {
      rows = await query(dbAdapter, [
        `SELECT ${INCOMING_WEBHOOK_ATTRIBUTE_COLUMNS}`,
        `FROM incoming_webhooks`,
        `WHERE username = `,
        param(requester.bearer),
        `ORDER BY created_at ASC`,
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to fetch incoming webhooks');
    }
    return rows.map((row) => ({ row }));
  },
);

// The checks a call naming one of the caller's webhooks by its `data.id`
// passes before the work acts on it.
async function namedIncomingWebhook(
  dbAdapter: Host['dbAdapter'],
  requester: UserRequester,
  body: RequestDocument,
): Promise<{ incomingWebhookId: string; exists: boolean } | Refusal> {
  let noAccount = await refuseWithoutAccount(dbAdapter, requester);
  if (noAccount) {
    return noAccount;
  }
  let document = documentJSON(requester, body);
  if (isRefusal(document)) {
    return document;
  }
  let incomingWebhookId = checkUUID(
    requester,
    document.json?.data?.id,
    'incomingWebhookId',
  );
  if (isRefusal(incomingWebhookId)) {
    return incomingWebhookId;
  }
  let owner = await incomingWebhookOwner(
    dbAdapter,
    requester,
    incomingWebhookId,
  );
  if (isRefusal(owner)) {
    return owner;
  }
  return { incomingWebhookId, exists: owner.exists };
}

// Deleting a webhook that does not exist succeeds, so a retried delete
// answers the same as the first.
export const deleteIncomingWebhook: ServerProcedure<
  { body: RequestDocument },
  void,
  'user',
  Host
> = defineProcedure(
  deleteIncomingWebhookDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<void | Refusal> => {
    let named = await namedIncomingWebhook(dbAdapter, requester, body);
    if (isRefusal(named)) {
      return named;
    }
    try {
      await query(dbAdapter, [
        `DELETE FROM incoming_webhooks WHERE id = `,
        param(named.incomingWebhookId),
        ` AND username = `,
        param(requester.bearer),
      ]);
    } catch (_error) {
      throw new ProcedureFailure(500, 'failed to delete incoming webhook');
    }
  },
);

// Issues a new signing secret for one of the caller's webhooks, the one time
// it is shown. A signature made with the old secret stops verifying as soon
// as this returns.
export const rotateIncomingWebhookSecret: ServerProcedure<
  { body: RequestDocument },
  IncomingWebhook,
  'user',
  Host
> = defineProcedure(
  rotateIncomingWebhookSecretDescriptor,
  async (
    { body },
    { requester }: ServerClearance<UserRequester>,
    { dbAdapter },
  ): Promise<IncomingWebhook | Refusal> => {
    let named = await namedIncomingWebhook(dbAdapter, requester, body);
    if (isRefusal(named)) {
      return named;
    }
    if (!named.exists) {
      return incomingWebhookNotFound(requester);
    }
    let rotated;
    try {
      rotated = await rotateSecret(dbAdapter, {
        id: named.incomingWebhookId,
        username: requester.bearer,
      });
    } catch (_error) {
      throw new ProcedureFailure(
        500,
        'failed to rotate incoming webhook signing secret',
      );
    }
    if (!rotated) {
      // Deleted between the lookup and the update.
      return incomingWebhookNotFound(requester);
    }
    return rotated;
  },
);

interface IncomingWebhookJSON {
  data: {
    type: 'incoming-webhook';
    attributes: {
      verificationType: string;
      verificationConfig: Record<string, unknown>;
    };
  };
}

function assertIsIncomingWebhookJSON(
  json: any,
): asserts json is IncomingWebhookJSON {
  if (typeof json !== 'object' || json === null) {
    throw new Error(`json must be an object`);
  }
  if (typeof json.data !== 'object' || json.data === null) {
    throw new Error(`data must be an object`);
  }
  if (json.data.type !== 'incoming-webhook') {
    throw new Error(`data.type must be 'incoming-webhook'`);
  }
  if (
    typeof json.data.attributes !== 'object' ||
    json.data.attributes === null
  ) {
    throw new Error(`data.attributes must be an object`);
  }
  if (typeof json.data.attributes.verificationType !== 'string') {
    throw new Error(`data.attributes.verificationType must be a string`);
  }
  if (
    typeof json.data.attributes.verificationConfig !== 'object' ||
    json.data.attributes.verificationConfig === null
  ) {
    throw new Error(`data.attributes.verificationConfig must be an object`);
  }
}
