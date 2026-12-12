import { SupportedMimeType } from '@cardstack/runtime-common';
import type {
  Refusal,
  RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  RunRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';

// The refusals a realm-server procedure's work returns once Clear has
// admitted its caller (ADR 055 §1.3): the call itself can't be served, as
// the route words it. Each is final, and names the caller and the person it
// acts for.

type WorkRequester = UserRequester | RunRequester;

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
    effectiveUser: requester.bearer,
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

// Answered at a status no reason names (a 409, a 422, a 503, or the status
// an upstream answered with), with the realm server's usual error body,
// carried as that answer.
export function answeredWith(
  requester: WorkRequester,
  status: number,
  statusText: string,
  message: string,
): Refusal {
  return workRefusal(
    requester,
    {
      code: 'http',
      response: new Response(JSON.stringify({ errors: [message] }), {
        status,
        statusText,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    },
    message,
  );
}
