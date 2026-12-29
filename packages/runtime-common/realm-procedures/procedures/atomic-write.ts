// `atomicWrite`: a batch of files added or updated all or nothing, as a
// procedure (ADR 055 §1.1, §1.3). The work of `POST /_atomic`. The route
// serves it through `Realm.serve`, and `/mcp`'s in-process access runs it
// through `Realm.execute`, each under the clearance the realm's Clear granted
// the call, so both give one answer for one requester (ADR 057 §1.1).
//
// The work reads the batch off the document it was sent and checks its shape
// here. The realm carries out the rest (`RealmProcedureHost.atomicWrite`):
// the policy gate for a caller the realm ACL declined, the archived realm's
// seal once the gate has decided, a card's own declared `create` or
// `update`, a run's staging in its overlay (ADR 027 §1.2), and otherwise the
// write itself, under the locks on every path the batch names. A refusal it
// meets comes back as an `atomic-write-refused` refusal, in the words the
// route answers with; a failure (a 5xx) is thrown as a `ProcedureFailure`.
//
// What stays HTTP-shaped belongs to the route's codec: reading the body and
// the request's headers (`AtomicWriteCall`), the 201 and its document, and
// the wording of a failure as the route's own error document.

import type {
  AtomicOperation,
  AtomicOperationResult,
  AtomicPayloadValidationError,
} from '../../atomic-document.ts';
import { serializableError, type CardError } from '../../error.ts';
import type { Clearance } from '../clearance.ts';
import {
  defineProcedure,
  isProcedureFailureStatus,
  ProcedureFailure,
} from '../contract.ts';
import type { Refusal } from '../refusal.ts';
import { workRefusal } from '../work-refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { WriteCall } from './card-write.ts';

// Each write in the batch is judged by the policy gate as the operation it
// amounts to, for a caller the realm ACL declined; the realm applies an
// archived realm's seal itself once the gate has decided every write; and an
// automation run's batch is staged in its overlay.
export const ATOMIC_WRITE: RealmDescriptor = {
  name: 'atomic.write',
  level: 'write',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    takesRunWrites: true,
    stagesRunWrites: 'write',
  },
};

export interface AtomicWriteRequest {
  // The request's document, as sent: `{ "atomic:operations": [...] }`.
  body: string;
  // What the write reads of the call beyond its document.
  call: AtomicWriteCall;
}

// What an atomic write reads of the call it serves beyond its document,
// as the route's codec decodes it from the request: what every verbatim write
// reads (`WriteCall`), and two of its own.
export interface AtomicWriteCall extends WriteCall {
  // Answer once the batch's own index pass has finished, not once its bytes
  // are durable (`?waitForIndex=true`).
  waitForIndex: boolean;
  // Broadcast the realm events the write makes; a caller may ask for none.
  broadcastRealmEvents: boolean;
}

// What a batch answers: where each file it wrote now is, by its canonical id,
// and when the realm first created it.
export interface AtomicWritten {
  results: AtomicOperationResult[];
}

// What the work hands the realm: the batch's operations, checked for shape.
export interface AtomicWrite {
  operations: AtomicOperation[];
  call: AtomicWriteCall;
}

// What the procedure reads of the realm.
type Writes = Pick<RealmProcedureHost, 'atomicWrite'>;

export const atomicWrite: RealmProcedure<
  AtomicWriteRequest,
  AtomicWritten,
  Writes
> = defineProcedure(ATOMIC_WRITE, write);

// The batch's shape is checked before anything is read: a body that is no
// atomic document is the caller's mistake, whatever the realm holds.
async function write(
  input: AtomicWriteRequest,
  clearance: Clearance,
  host: Writes,
): Promise<AtomicWritten | Refusal> {
  let json: unknown;
  try {
    json = JSON.parse(input.body);
  } catch {
    return atomicRefusal(clearance, 400, [
      {
        title: INVALID_FORMAT,
        detail: `Request body is not valid JSON`,
      },
    ]);
  }
  let errors = atomicShapeErrors(json);
  if (errors.length > 0) {
    // Every shape error is answered together, at 400 whatever each says.
    return atomicRefusal(clearance, 400, errors);
  }
  return await host.atomicWrite(clearance, {
    operations: (json as Record<string, unknown>)[
      'atomic:operations'
    ] as AtomicOperation[],
    call: input.call,
  });
}

const INVALID_FORMAT = 'Invalid atomic:operations format';

// What is wrong with a batch's shape, before anything it names is read: no
// operations list, an entry that is no operation object, an operation other
// than `add` or `update`, one naming no path, a resource other than a card or
// source.
export function atomicShapeErrors(
  json: unknown,
): AtomicPayloadValidationError[] {
  let operations =
    json !== null && typeof json === 'object'
      ? (json as Record<string, unknown>)['atomic:operations']
      : undefined;
  let errors: AtomicPayloadValidationError[] = [];
  if (!operations || !Array.isArray(operations)) {
    errors.push({
      title: INVALID_FORMAT,
      detail: `Request body must contain 'atomic:operations' array`,
      status: 400,
    });
    return errors;
  }
  for (let operation of operations) {
    if (
      operation === null ||
      typeof operation !== 'object' ||
      Array.isArray(operation)
    ) {
      errors.push({
        title: INVALID_FORMAT,
        detail: `Request operation must be an object`,
        status: 400,
      });
      continue;
    }
    if (operation.op !== 'add' && operation.op !== 'update') {
      errors.push({
        title: INVALID_FORMAT,
        detail: `You tried to use an unsupported operation type: '${operation.op}'. Only 'add' and 'update' operations are currently supported`,
        status: 422,
      });
    }
    if (!operation.href) {
      errors.push({
        title: INVALID_FORMAT,
        detail: `Request operation must contain 'href' property`,
        status: 400,
      });
    }
    if (
      operation.data &&
      !(operation.data.type == 'card' || operation.data.type == 'source')
    ) {
      errors.push({
        title: INVALID_FORMAT,
        detail: `You tried to use an unsupported resource type: '${operation.data.type}'. Only 'card' and 'source' resource types are currently supported`,
        status: 422,
      });
    }
  }
  return errors;
}

// A batch the realm refused, as a JSON:API errors document at `status`, each
// error as the route words it. `alreadyExists` names the paths an `add`
// found already holding a file, which a connector tells its caller to edit
// instead.
export function atomicRefusal(
  clearance: Clearance,
  status: number,
  worded: readonly object[],
  alreadyExists?: string[],
): Refusal {
  let errors = worded as Record<string, unknown>[];
  return workRefusal(
    clearance,
    {
      code: 'atomic-write-refused',
      refused: {
        as: 'errors',
        status,
        errors,
        ...(alreadyExists?.length ? { alreadyExists } : {}),
      },
    },
    atomicRefusalMessage(errors),
  );
}

// A refusal's message: what each error says, in order.
export function atomicRefusalMessage(errors: Record<string, unknown>[]) {
  return errors
    .map((error) =>
      typeof error.detail === 'string'
        ? error.detail
        : typeof error.title === 'string'
          ? error.title
          : 'the batch was refused',
    )
    .join('; ');
}

// A card error the write raised, as the route answers it: the realm's error
// document for it, with its message as the JSON:API `detail` as well, since
// `detail` is where a client reads what went wrong and where `boxel` finds
// the file it names. One at a 5xx is the write failing, not a refusal, and is
// thrown (ADR 055 §1.3), still answered in those words. A card error the
// batch's own checks raise, such as a file over the realm's size limit, is
// answered as the realm answers any card error, with no `detail` of its own
// (`withDetail: false`).
export function atomicCardErrorRefusal(
  clearance: Clearance,
  error: CardError,
  { withDetail = true }: { withDetail?: boolean } = {},
): Refusal {
  if (isProcedureFailureStatus(error.status)) {
    throw new AtomicWriteFailure(error.status, error.message, error);
  }
  let retryAfterSeconds = error.meta?.retryAfterSeconds;
  return workRefusal(
    clearance,
    {
      code: 'atomic-write-refused',
      refused: {
        as: 'card-error',
        status: error.status,
        ...(error.title !== undefined ? { title: error.title } : {}),
        body: withDetail
          ? { ...serializableError(error), detail: error.message }
          : serializableError(error),
        ...(typeof retryAfterSeconds === 'number' ? { retryAfterSeconds } : {}),
      },
    },
    error.message,
  );
}

// What a batch that failed for a reason of the server's says to its caller.
export const ATOMIC_WRITE_FAILED = 'The files could not be written. Try again.';

// A batch that failed as it wrote, for a reason of the server's (ADR 055
// §1.3). Its message is worded for any caller, and is what `/mcp` answers
// with, as `unavailable`. What the server said (`serverMessage`, and the
// card error the write raised, where it raised one) goes only to the
// route's own codec, which answers it as `/_atomic` does: the card error, or
// a `Write Error` with that message.
export class AtomicWriteFailure extends ProcedureFailure {
  cardError: CardError | undefined;
  serverMessage: string;
  constructor(status: number, serverMessage: string, cardError?: CardError) {
    let retryAfterSeconds = cardError?.meta?.retryAfterSeconds;
    super(
      status,
      ATOMIC_WRITE_FAILED,
      typeof retryAfterSeconds === 'number'
        ? { meta: { retryAfterSeconds } }
        : {},
    );
    this.name = 'AtomicWriteFailure';
    this.cardError = cardError;
    this.serverMessage = serverMessage;
  }
}
