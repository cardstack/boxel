import { ProcedureFailure } from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  Refusal,
  RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  RunRequester,
  ServiceRequester,
  UserRequester,
  WorkerRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';

// The refusals a realm-server procedure's work returns once Clear has
// admitted its caller (ADR 055 §1.3): the call itself can't be served, as
// the route words it. Each is final, and names the caller and the person it
// acts for, if any. What fails rather than refuses throws a `ProcedureFailure`.

type WorkRequester =
  | UserRequester
  | RunRequester
  | WorkerRequester
  | ServiceRequester;

function workRefusal(
  requester: WorkRequester,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester,
    ...(requester.kind === 'user' || requester.kind === 'run'
      ? { effectiveUser: requester.bearer }
      : {}),
    message,
  };
}

// Answered 403.
export function forbidden(requester: WorkRequester, message: string): Refusal {
  return workRefusal(requester, { code: 'forbidden' }, message);
}

// Answered 400.
export function invalidInput(
  requester: WorkRequester,
  message: string,
): Refusal {
  return workRefusal(requester, { code: 'invalid-input' }, message);
}

// Answered 404.
export function notFound(requester: WorkRequester, message: string): Refusal {
  return workRefusal(requester, { code: 'not-found' }, message);
}

// Answered 400, as the route that creates a workspace answers an endpoint
// that exists. `id` names what exists.
export function alreadyExists(
  requester: WorkRequester,
  id: string,
  message: string,
): Refusal {
  return workRefusal(requester, { code: 'already-exists', id }, message);
}

// Answered 409.
export function conflict(requester: WorkRequester, message: string): Refusal {
  return workRefusal(requester, { code: 'conflict' }, message);
}

// Answered 422.
export function unprocessable(
  requester: WorkRequester,
  message: string,
): Refusal {
  return workRefusal(requester, { code: 'unprocessable' }, message);
}

// Answered 425.
export function tooEarly(requester: WorkRequester, message: string): Refusal {
  return workRefusal(requester, { code: 'too-early' }, message);
}

// What an outcome worded by its HTTP status is, for the checks and calls
// that word theirs that way (a run's caps, a credit check, the outbound
// guard): a refusal of the call, for a status that refuses it, and a
// failure, for one that says the server or an upstream couldn't serve it.
// A status that is neither is a programming error.
export function refusalOrFailure(
  requester: WorkRequester,
  status: number,
  message: string,
): Refusal | ProcedureFailure {
  switch (status) {
    case 400:
      return invalidInput(requester, message);
    case 401:
      return workRefusal(
        requester,
        { code: 'authentication-required' },
        message,
      );
    case 403:
      return forbidden(requester, message);
    case 409:
      return conflict(requester, message);
    case 422:
      return unprocessable(requester, message);
    case 500:
    case 502:
    case 503:
    case 504:
      return new ProcedureFailure(status, message);
    default:
      throw new Error(`no refusal or failure is answered ${status}`);
  }
}

// A refusal, returned, or a failure, thrown: what the work does with an
// outcome `refusalOrFailure` read.
export function refuseOrFail(outcome: Refusal | ProcedureFailure): Refusal {
  if (outcome instanceof ProcedureFailure) {
    throw outcome;
  }
  return outcome;
}
