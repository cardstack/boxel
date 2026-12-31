import type { Clearance } from './clearance.ts';
import type { OperationError } from '../card-operations/types.ts';
import type {
  FileWriteError,
  Refusal,
  RefusalReason,
} from './refusal-value.ts';

// A refusal a realm procedure's work returns once Clear has admitted its
// caller (ADR 055 §1.3): the call itself can't be served, as the route words
// it. It is final, and names the caller and the person it acts for.
export function workRefusal(
  clearance: Clearance,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message,
  };
}

// Answered 400 with the message.
export function invalidInput(clearance: Clearance, message: string): Refusal {
  return workRefusal(clearance, { code: 'invalid-input' }, message);
}

// A file write the realm refused, in the form its route answers it in (see
// `FileWriteError`).
export function fileWriteRefused(
  clearance: Clearance,
  error: FileWriteError,
): Refusal {
  return workRefusal(
    clearance,
    { code: 'file-write-refused', error },
    error.detail,
  );
}

// An operations batch the realm refused, in the form the envelope answers it
// in.
export function operationsRefused(
  clearance: Clearance,
  error: OperationError,
): Refusal {
  return workRefusal(
    clearance,
    { code: 'operations-refused', error },
    error.detail,
  );
}
