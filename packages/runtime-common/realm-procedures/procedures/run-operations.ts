// `runOperations`: the operations envelope, `QUERY` and `POST` of a batch of
// named card operations to `/_operations`, committed all or nothing, as
// procedures (ADR 055 §1.1, §1.3). The routes serve them through
// `Realm.serve`, and `/mcp`'s in-process access runs them through
// `Realm.execute`, under the clearance the realm's Clear granted the call.
//
// The batch is asked at its own level: one procedure per entry mode, sharing
// one body. A `QUERY` batch is cleared at read, and refuses an entry that
// writes or needs the realm's write authority; a `POST` batch is cleared at
// write. The realm carries the batch out (`RealmProcedureHost.runOperations`):
// it resolves every entry through the policy gate where the caller is one the
// realm ACL declined, runs the reads, hands the writes to the coordinator, and
// waits at most its bound for the batch's own index pass, unless the call
// asked not to wait. A batch's own refusal comes back as `operations-refused`,
// carried in the form the route answers it in; the archived seal as the
// refusal it is. A batch the server or an upstream failed (a 5xx) is thrown
// as an `OperationsFailure`.
//
// A call through `/mcp` may not send a request outside the realm: a `callApi`
// spends stored credentials, which no OAuth scope covers, so the realm
// refuses a batch holding one before anything runs.
//
// What stays HTTP-shaped belongs to the route's codec: reading the request's
// content type, body and headers (`WriteCall`), and the response's status and
// headers.

import { ANONYMOUS_OPERATIONS } from '../../anonymous-admission.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure, ProcedureFailure } from '../contract.ts';
import type { OperationError } from '../../card-operations/types.ts';
import type { Refusal } from '../refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { WriteCall } from './card-write.ts';

// The envelope consumes the ACL's outcome, so a caller the ACL declined has
// every entry resolved through the realm's policy; it applies an archived
// realm's seal itself, once every entry has resolved; a caller who isn't
// signed in is admitted where the policy opens an entry's operation to one;
// and an automation run's batch is staged in its overlay, a `POST` being how
// a run sends its writes and its `callApi` entries.
const OPERATIONS_POSTURE = {
  consumesCoarseOutcome: true,
  appliesArchivedSeal: true,
  anonymous: ANONYMOUS_OPERATIONS,
} as const;

export const RUN_OPERATIONS_WRITE: RealmDescriptor = {
  name: 'operations.write',
  level: 'write',
  posture: { ...OPERATIONS_POSTURE, takesRunWrites: true },
};

export const RUN_OPERATIONS_READ: RealmDescriptor = {
  name: 'operations.read',
  level: 'read',
  posture: OPERATIONS_POSTURE,
};

export interface RunOperationsInput {
  // The realm the batch is sent to.
  url: string;
  // The request's body, as sent: the envelope, not yet parsed.
  body: string;
  // Whether the call's media type names the operations extension, which a
  // batch must be sent under.
  sentAsOperations: boolean;
  // The batch is made from inside a render, which reaches no `callApi`.
  duringPrerender: boolean;
  // What the batch reads of the call beyond its body.
  call: WriteCall;
}

// What a batch answers: one result per entry, in the tree the batch was sent
// as (`atomic:results`).
export interface BatchResults {
  'atomic:results': unknown[];
}

// A batch the server or an upstream failed (ADR 055 §1.3): an entry's error
// at a 5xx status, such as an upstream timeout or a write lock never
// acquired. Its message is what `/mcp` answers with, as `unavailable`, and
// says the batch's writes may have landed. The route's codec answers the
// error itself (`error`), in the envelope's error document.
export class OperationsFailure extends ProcedureFailure {
  error: OperationError;
  constructor(error: OperationError) {
    super(
      error.status,
      `The batch could not be run: ${error.detail.replace(/\.?$/, '.')} ` +
        `Read the cards it names ` +
        `before sending it again: its writes may have landed.`,
      {
        ...(error.id !== undefined ? { id: error.id } : {}),
        meta: { ...error.meta, code: error.code },
      },
    );
    this.name = 'OperationsFailure';
    this.error = error;
  }
}

// What the procedures read of the realm.
type Batches = Pick<RealmProcedureHost, 'runOperations'>;

export const runOperationsWrite: RealmProcedure<
  RunOperationsInput,
  BatchResults,
  Batches
> = defineProcedure(RUN_OPERATIONS_WRITE, run);

export const runOperationsRead: RealmProcedure<
  RunOperationsInput,
  BatchResults,
  Batches
> = defineProcedure(RUN_OPERATIONS_READ, run);

async function run(
  input: RunOperationsInput,
  clearance: Clearance,
  host: Batches,
): Promise<BatchResults | Refusal> {
  return await host.runOperations(clearance, input);
}
