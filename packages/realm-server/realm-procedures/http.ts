// The realm server's mapper from a refusal to the response a route answers
// it with: one place where a refusal's bytes are decided for every route the
// realm server's Clear admits, and for a refusal a procedure returns. The
// realm's own mapper (`runtime-common/realm-procedures/http.ts`) carries the
// realm's headers and answers in the realm's wording, so it is not this one.
//
// An authentication refusal is the server's `401` JSON error and a
// permission refusal its `403` one, each with the refusal's message, which
// Clear words as the route's posture asks. An OAuth refusal is answered as the
// Boxel API's own admission answers it (`lib/oauth-provider/boxel-api.ts`),
// with the resource's challenge. Nothing here logs: a refusal is logged where
// it is decided.

import type Koa from 'koa';
import type { ChallengeWording } from '@cardstack/runtime-common/realm-procedures/http';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import {
  sendResponseForBadRequest,
  sendResponseForForbiddenRequest,
  sendResponseForNotFound,
  sendResponseForUnauthorizedRequest,
  setContextResponse,
} from '../middleware/index.ts';

export async function answerRefusal(
  ctxt: Koa.Context,
  refusal: Refusal,
  challenge?: ChallengeWording,
): Promise<void> {
  let { reason, message } = refusal;
  switch (reason.code) {
    case 'authentication-required':
      await sendResponseForUnauthorizedRequest(ctxt, message);
      return;
    case 'forbidden':
    case 'not-a-direct-writer':
    case 'archived':
      await sendResponseForForbiddenRequest(ctxt, message);
      return;
    case 'token-not-in-header':
      ctxt.status = 400;
      ctxt.set('WWW-Authenticate', 'Bearer error="invalid_request"');
      ctxt.body = { error: 'invalid_request' };
      return;
    case 'form-body-too-large':
      ctxt.status = 413;
      ctxt.body = { error: 'invalid_request' };
      return;
    case 'token-refused':
    case 'route-not-mapped':
    case 'assume-user':
      ctxt.status = 401;
      ctxt.set(
        'WWW-Authenticate',
        requireChallenge(challenge, reason.code)({ error: 'invalid_token' }),
      );
      ctxt.body = { error: 'invalid_token' };
      return;
    case 'insufficient-scope':
    case 'ceiling-exceeded': {
      // The body names the scopes too, as the Boxel API's route map refusal
      // does, for a client that reads the body rather than the challenge.
      let { scope } = reason;
      ctxt.status = 403;
      ctxt.set(
        'WWW-Authenticate',
        requireChallenge(
          challenge,
          reason.code,
        )({ error: 'insufficient_scope', scope }),
      );
      ctxt.body = { error: 'insufficient_scope', scope: scope.join(' ') };
      return;
    }
    case 'invalid-input':
      await sendResponseForBadRequest(ctxt, message);
      return;
    case 'not-found':
      await sendResponseForNotFound(ctxt, message);
      return;
    case 'http':
      await setContextResponse(ctxt, reason.response);
      return;
    default: {
      let unknown: never = reason;
      throw new Error(`unknown refusal reason ${JSON.stringify(unknown)}`);
    }
  }
}

// The resource's challenge, which an OAuth refusal needs: a route that can
// admit an OAuth caller is handed one, so its absence is a wiring fault.
function requireChallenge(
  challenge: ChallengeWording | undefined,
  code: string,
): ChallengeWording {
  if (!challenge) {
    throw new Error(
      `an OAuth refusal (${code}) needs the resource's challenge to be worded`,
    );
  }
  return challenge;
}
