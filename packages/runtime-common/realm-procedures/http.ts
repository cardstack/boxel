import { createResponse } from '../create-response.ts';
import { CardError, badRequest, responseWithError } from '../error.ts';
import type { RealmOAuthResource } from '../oauth-route-admission.ts';
import type { RequestContext } from '../realm.ts';
import { SupportedMimeType } from '../router.ts';
import type { Refusal, RefusalReason } from './refusal.ts';

// The one mapping from a refusal to the HTTP response the realm answers it
// with, and its inverse. The realm's pipeline answers every refusal it makes
// through `httpResponseFor`, so a refusal's bytes are decided in one place,
// and an in-process caller that holds the same refusal never sees them.
// Nothing here logs: a refusal is logged where it is decided.

// What an OAuth refusal's challenge is built with: the resource's own
// `challenge`, which names its metadata document (`oauth-route-admission.ts`).
export type ChallengeWording = RealmOAuthResource['challenge'];

export interface HttpMapping {
  requestContext: RequestContext;
  // Required for an OAuth refusal the resource words; an OAuth refusal with
  // none is a programming error, not a response.
  challenge?: ChallengeWording;
}

// The response the realm gives for `refusal`, reason by reason. A refusal of
// authentication is its message as text with the realm's identity headers; a
// refusal of authorization is its message as text and nothing else, not even
// the realm's headers; the archived seal and a run's direct-writer refusal
// are JSON:API errors with a stable `code`; an OAuth refusal is a JSON
// `{error}` with its challenge, as RFC 6750 §3 has it.
export function httpResponseFor(
  refusal: Refusal,
  { requestContext, challenge }: HttpMapping,
): Response {
  let { reason, message } = refusal;
  switch (reason.code) {
    case 'authentication-required':
      return createResponse({
        body: message,
        init: {
          status: 401,
          headers: {
            'X-Boxel-Realm-Url': requestContext.realm.url,
          },
        },
        requestContext,
      });
    case 'forbidden':
      return new Response(`${message}`, {
        status: 403,
      });
    case 'archived':
      // 403 (not 404) carrying an "archived" marker — both a dedicated
      // header and a JSON:API error with a stable `code` — so the client can
      // distinguish a sealed realm from a generic forbidden response and
      // render the right message.
      return createResponse({
        body: JSON.stringify({
          errors: [
            {
              status: '403',
              code: 'archived',
              title: 'Realm Archived',
              detail: message,
            },
          ],
        }),
        init: {
          status: 403,
          headers: {
            'content-type': SupportedMimeType.JSONAPI,
            'X-Boxel-Realm-Archived': 'true',
            'X-Boxel-Realm-Url': requestContext.realm.url,
          },
        },
        requestContext,
      });
    case 'not-a-direct-writer':
      return createResponse({
        body: JSON.stringify({
          errors: [
            {
              status: '403',
              code: 'not-a-direct-writer',
              title: 'Forbidden',
              detail: message,
            },
          ],
        }),
        init: {
          status: 403,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
        requestContext,
      });
    case 'token-not-in-header':
      return oauthRefusal(requestContext, 400, 'invalid_request', {
        challenge: 'Bearer error="invalid_request"',
      });
    case 'form-body-too-large':
      return oauthRefusal(requestContext, 413, 'invalid_request', {});
    case 'token-refused':
    case 'route-not-mapped':
    case 'assume-user':
      return oauthRefusal(requestContext, 401, 'invalid_token', {
        challenge: requireChallenge(
          challenge,
          reason,
        )({
          error: 'invalid_token',
        }),
      });
    case 'insufficient-scope':
    case 'ceiling-exceeded':
      return oauthRefusal(requestContext, 403, 'insufficient_scope', {
        challenge: requireChallenge(
          challenge,
          reason,
        )({ error: 'insufficient_scope', scope: reason.scope }),
      });
    case 'invalid-input':
      return badRequest({ message, requestContext });
    case 'not-found':
      return responseWithError(
        new CardError(message, {
          status: 404,
          ...(reason.id ? { id: reason.id } : {}),
        }),
        requestContext,
      );
    case 'http':
      return reason.response;
    default: {
      let unknown: never = reason;
      throw new Error(`unknown refusal reason ${JSON.stringify(unknown)}`);
    }
  }
}

// The resource's challenge, which an OAuth refusal the resource words needs.
function requireChallenge(
  challenge: ChallengeWording | undefined,
  reason: RefusalReason,
): ChallengeWording {
  if (!challenge) {
    throw new Error(
      `an OAuth refusal (${reason.code}) needs the resource's challenge to be worded`,
    );
  }
  return challenge;
}

function oauthRefusal(
  requestContext: RequestContext,
  status: 400 | 401 | 403 | 413,
  error: 'invalid_request' | 'invalid_token' | 'insufficient_scope',
  { challenge }: { challenge?: string },
): Response {
  return createResponse({
    body: JSON.stringify({ error }),
    init: {
      status,
      headers: {
        'content-type': SupportedMimeType.JSON,
        ...(challenge ? { 'WWW-Authenticate': challenge } : {}),
      },
    },
    requestContext,
  });
}

// What a refusal's response says about it: the reason the bytes name, and
// the message where the bytes carry one.
export interface WordedRefusal {
  reason: RefusalReason;
  message?: string;
}

// The inverse of `httpResponseFor`, for tests: the refusal a response words,
// or undefined for a response that is no refusal of the mapper's. Reasons the
// wording does not tell apart read as the first of them: a 401
// `invalid_token` is `token-refused` (the route map and assume-user refusals
// are worded the same), and a 403 `insufficient_scope` is
// `insufficient-scope` (the ceiling's is worded the same, with its own scope
// list). Never the escape hatch, whose response is anyone's, and never a
// `400` or a `404`: those are worded as the route words a malformed or
// missing target, which the mapper gives the same bytes but cannot tell from
// a route's own answer.
export async function refusalFromHttpResponse(
  response: Response,
): Promise<WordedRefusal | undefined> {
  let contentType = response.headers.get('content-type') ?? '';
  let body = await response.clone().text();
  if (contentType.startsWith(SupportedMimeType.JSON)) {
    let parsed = parseJSON(body);
    if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) {
      return undefined;
    }
    let challenge = response.headers.get('www-authenticate') ?? '';
    let error = (parsed as { error: unknown }).error;
    if (response.status === 400 && error === 'invalid_request') {
      return { reason: { code: 'token-not-in-header' } };
    }
    if (response.status === 413 && error === 'invalid_request') {
      return { reason: { code: 'form-body-too-large' } };
    }
    if (response.status === 401 && error === 'invalid_token') {
      return { reason: { code: 'token-refused' } };
    }
    if (response.status === 403 && error === 'insufficient_scope') {
      return {
        reason: { code: 'insufficient-scope', scope: scopeOf(challenge) },
      };
    }
    return undefined;
  }
  if (contentType.startsWith(SupportedMimeType.JSONAPI)) {
    if (response.status !== 403) {
      return undefined;
    }
    let parsed = parseJSON(body) as
      | { errors?: { code?: unknown; detail?: unknown }[] }
      | undefined;
    let error = parsed?.errors?.[0];
    if (!error || parsed?.errors?.length !== 1) {
      return undefined;
    }
    let message = typeof error.detail === 'string' ? error.detail : undefined;
    if (
      error.code === 'archived' &&
      response.headers.get('x-boxel-realm-archived') === 'true'
    ) {
      return { reason: { code: 'archived' }, message };
    }
    if (error.code === 'not-a-direct-writer') {
      return { reason: { code: 'not-a-direct-writer' }, message };
    }
    return undefined;
  }
  if (contentType.startsWith('text/plain')) {
    if (response.status === 401) {
      return { reason: { code: 'authentication-required' }, message: body };
    }
    if (response.status === 403) {
      return { reason: { code: 'forbidden' }, message: body };
    }
  }
  return undefined;
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The `scope` parameter of a challenge, as RFC 6750 §3 writes it: a quoted,
// space-separated list.
function scopeOf(challenge: string): string[] {
  let match = /\bscope="([^"]*)"/.exec(challenge);
  return match?.[1] ? match[1].split(' ').filter(Boolean) : [];
}
