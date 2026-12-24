// The system key procedures: listing, showing, adding, replacing, deleting a
// system key and setting its response size cap. The work of `/_system-keys`
// and `/_system-keys/:id`, which only an operator with an operator token for
// `system-keys` calls. None of them answers with a key's value.
//
// Each answers as the operator routes always have: a status and a JSON body,
// the body `{ errors: [message] }` for a refusal the work words itself (a
// `SystemKeyError`, a body that is no JSON object, a body over the limit).
// The operator routes not yet served from a procedure (platform secrets, the
// platform OAuth clients) answer through the same `operatorAnswer`.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import * as systemKeys from '../../lib/system-keys.ts';
import {
  SystemKeyError,
  type SystemKeyCreditStrategy,
} from '../../lib/system-keys.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

type Clearance = ServerClearance<AdmittedRequester<'service'>>;

// An operator route's answer: its status, and the JSON body it is written
// with.
export interface OperatorAnswer {
  status: number;
  body: unknown;
}

export const MAX_SYSTEM_KEY_BODY_BYTES = 64 * 1024;

// A body over `MAX_SYSTEM_KEY_BODY_BYTES`, which is never buffered whole.
export class BodyTooLarge extends Error {}

// A refusal an operator route answers with its own status and message: one
// whose message names no value.
export type OperatorRefusal = new (
  ...args: any[]
) => Error & { status: number };

// Runs an operator route's work: its answer, or a refusal it threw as one
// with its status, or an oversized body as 413. Any other error is left to
// the server's error handling.
export async function operatorAnswer(
  work: () => Promise<OperatorAnswer>,
  refusals: OperatorRefusal[] = [],
): Promise<OperatorAnswer> {
  try {
    return await work();
  } catch (e) {
    if (
      e instanceof SystemKeyError ||
      refusals.some((refusal) => e instanceof refusal)
    ) {
      let refusal = e as Error & { status: number };
      return { status: refusal.status, body: { errors: [refusal.message] } };
    }
    if (e instanceof BodyTooLarge) {
      return {
        status: 413,
        body: {
          errors: [
            `the body is larger than ${MAX_SYSTEM_KEY_BODY_BYTES} bytes`,
          ],
        },
      };
    }
    throw e;
  }
}

// A body's text as a JSON object: refused 400 when it is no JSON, or no
// object, and `BodyTooLarge` when the codec found it over the limit
// (`undefined`). An empty body is an empty object.
export function jsonObjectOf(text: string | undefined): Record<string, any> {
  if (text === undefined) {
    throw new BodyTooLarge();
  }
  let body: unknown;
  try {
    body = JSON.parse(text || '{}');
  } catch {
    throw new SystemKeyError(400, 'the body is not JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new SystemKeyError(400, 'the body must be a JSON object');
  }
  return body as Record<string, any>;
}

// What a write is told about who made it, beside the operator token's
// signing time, which its requester carries: the address the client-address
// middleware worked out.
export interface OperatorCall {
  clientAddress: string | null;
}

// A key the call names (`:id`).
export interface SystemKeyId {
  id: string;
}

// A call that sends a body: its text, or `undefined` when it was over the
// limit.
export interface OperatorBody {
  body: string | undefined;
}

// Every system key call is about the server, and only an operator with a
// `system-keys` token makes it.
function descriptor(
  name: string,
  level: 'read' | 'write',
): ServerDescriptor<'service'> {
  return {
    name,
    level,
    target: 'server',
    posture: {
      callers: 'service',
      service: { name: 'operator', scope: 'system-keys' },
    },
  };
}

function callerOf(clearance: Clearance, { clientAddress }: OperatorCall) {
  let { requester } = clearance;
  return {
    clientAddress,
    tokenIssuedAt: requester.service === 'operator' ? requester.issuedAt : null,
  };
}

export const listSystemKeysDescriptor = descriptor('listSystemKeys', 'read');

export const listSystemKeys: ServerProcedure<
  Record<string, never>,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(listSystemKeysDescriptor, async (_input, _c, host) =>
  operatorAnswer(async () => ({
    status: 200,
    body: { keys: await systemKeys.listSystemKeys(host.dbAdapter) },
  })),
);

export const showSystemKeyDescriptor = descriptor('showSystemKey', 'read');

export const showSystemKey: ServerProcedure<
  SystemKeyId,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(showSystemKeyDescriptor, async ({ id }, _c, host) =>
  operatorAnswer(async () => ({
    status: 200,
    body: await systemKeys.getSystemKey(host.dbAdapter, id),
  })),
);

export const addSystemKeyDescriptor = descriptor('addSystemKey', 'write');

// Body: `destination`, `authMethod` (`header` or `url-parameter`, default
// `header`), `paramName`, `creditStrategy` (`openrouter` or `none`),
// `supportsStreaming`, `value` and `note`.
export const addSystemKey: ServerProcedure<
  OperatorBody & OperatorCall,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(addSystemKeyDescriptor, async (input, clearance, host) =>
  operatorAnswer(async () => {
    let body = jsonObjectOf(input.body);
    if (typeof body.destination !== 'string') {
      throw new SystemKeyError(400, 'a destination is required');
    }
    if (typeof body.creditStrategy !== 'string') {
      throw new SystemKeyError(400, 'a credit strategy is required');
    }
    if (body.paramName != null && typeof body.paramName !== 'string') {
      throw new SystemKeyError(400, 'the parameter name must be a string');
    }
    if (
      body.supportsStreaming != null &&
      typeof body.supportsStreaming !== 'boolean'
    ) {
      throw new SystemKeyError(400, 'supportsStreaming must be a boolean');
    }
    let key = await systemKeys.addSystemKey(host.dbAdapter, {
      destination: body.destination,
      authMethod: body.authMethod ?? 'header',
      paramName: body.paramName ?? null,
      // `addSystemKey` refuses a strategy it doesn't know.
      creditStrategy: body.creditStrategy as SystemKeyCreditStrategy,
      supportsStreaming: body.supportsStreaming ?? false,
      value: body.value,
      note: body.note,
      caller: callerOf(clearance, input),
    });
    return { status: 201, body: { key } };
  }),
);

export const replaceSystemKeyDescriptor = descriptor(
  'replaceSystemKey',
  'write',
);

// Body: `value` and `note`.
export const replaceSystemKey: ServerProcedure<
  SystemKeyId & OperatorBody & OperatorCall,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(
  replaceSystemKeyDescriptor,
  async (input, clearance, host) =>
    operatorAnswer(async () => {
      let body = jsonObjectOf(input.body);
      let key = await systemKeys.replaceSystemKey(host.dbAdapter, input.id, {
        value: body.value,
        note: body.note,
        caller: callerOf(clearance, input),
      });
      return { status: 200, body: { key } };
    }),
);

export const deleteSystemKeyDescriptor = descriptor('deleteSystemKey', 'write');

// Body: `note`.
export const deleteSystemKey: ServerProcedure<
  SystemKeyId & OperatorBody & OperatorCall,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(deleteSystemKeyDescriptor, async (input, clearance, host) =>
  operatorAnswer(async () => {
    let body = jsonObjectOf(input.body);
    let key = await systemKeys.deleteSystemKey(host.dbAdapter, input.id, {
      note: body.note,
      caller: callerOf(clearance, input),
    });
    return { status: 200, body: { deleted: key } };
  }),
);

export const setSystemKeyResponseCapDescriptor = descriptor(
  'setSystemKeyResponseCap',
  'write',
);

// Body: `bytes`, a whole number of bytes or null to clear the key's own cap,
// and `note`.
export const setSystemKeyResponseCap: ServerProcedure<
  SystemKeyId & OperatorBody & OperatorCall,
  OperatorAnswer,
  'service',
  Reads
> = defineProcedure(
  setSystemKeyResponseCapDescriptor,
  async (input, clearance, host) =>
    operatorAnswer(async () => {
      let body = jsonObjectOf(input.body);
      if (
        !('bytes' in body) ||
        (body.bytes !== null && typeof body.bytes !== 'number')
      ) {
        throw new SystemKeyError(
          400,
          'bytes is required: a whole number of bytes, or null to clear the cap',
        );
      }
      let key = await systemKeys.setSystemKeyResponseCap(
        host.dbAdapter,
        input.id,
        {
          bytes: body.bytes,
          note: body.note,
          caller: callerOf(clearance, input),
        },
      );
      return { status: 200, body: { key } };
    }),
);
