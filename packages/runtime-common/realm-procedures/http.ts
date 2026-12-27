import {
  anonymousCountRefusal,
  countRefusalResponse,
} from '../anonymous-admission.ts';
import { RESOURCE_ALREADY_EXISTS_TITLE } from '../constants.ts';
import { errorsDocument } from '../card-operations/envelope.ts';
import {
  AUTHENTICATION_REQUIRED,
  type OperationError,
} from '../card-operations/types.ts';
import { CONNECT_SESSION_DEAD } from '../connect-session.ts';
import { createResponse } from '../create-response.ts';
import {
  CardError,
  badRequest,
  responseWithError,
  systemError,
} from '../error.ts';
import type { RealmOAuthResource } from '../oauth-route-admission.ts';
import type { RequestContext } from '../realm.ts';
import { SupportedMimeType } from '../router.ts';
import { buildSearchErrorBody, searchErrorHeaders } from '../search-utils.ts';
import { shownMessage } from './disclose.ts';
import type {
  AtomicWriteRefusal,
  CardWriteError,
  FileWriteError,
  Refusal,
  RefusalReason,
  RunRefusal,
  ShownAs,
} from './refusal.ts';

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
  // The media type of the route the request was routed to. A malformed query
  // (`invalid-query`) is answered in the representation the caller asked for,
  // and as card+json where no route is named.
  mediaType?: SupportedMimeType;
}

// The response the realm gives for `refusal`: what Disclose shows it as,
// where it masks it, and otherwise its reason. A refusal of authentication is
// its message as text with the realm's identity headers; a refusal of
// authorization is its message as text and nothing else, not even the
// realm's headers; the archived seal, a run's direct-writer refusal and a
// render no credential of the caller's can hold to its ceiling are JSON:API
// errors with a stable `code`; an OAuth refusal is a JSON `{error}`
// with its challenge, as RFC 6750 §3 has it; the anonymous budget's refusals
// are JSON:API errors that say when to try again.
export function httpResponseFor(
  refusal: Refusal,
  { requestContext, challenge, mediaType }: HttpMapping,
): Response {
  let { reason, message, shown } = refusal;
  if (shown) {
    return shownResponse(shown, requestContext);
  }
  switch (reason.code) {
    case 'authentication-required':
      return createResponse({
        body: message,
        init: {
          status: 401,
          headers: {
            'X-Boxel-Realm-Url': requestContext.disclosure.realmURL,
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
            'X-Boxel-Realm-Url': requestContext.disclosure.realmURL,
          },
        },
        requestContext,
      });
    case 'not-a-direct-writer':
    case 'render-credential-unavailable':
      return createResponse({
        body: JSON.stringify({
          errors: [
            {
              status: '403',
              code: reason.code,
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
    case 'run-write-not-staged':
      return createResponse({
        body: JSON.stringify({
          errors: [
            {
              status: '403',
              code: 'run-write-not-staged',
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
    case 'not-a-run':
      return runErrorResponse(
        {
          status: 403,
          code: 'not-a-run',
          ...(reason.title ? { title: reason.title } : {}),
          detail: message,
        },
        requestContext,
      );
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
      return badRequest({
        message,
        requestContext,
        ...(reason.id ? { id: reason.id } : {}),
        ...(reason.lid ? { lid: reason.lid } : {}),
      });
    case 'not-found':
      return responseWithError(
        new CardError(message, {
          status: 404,
          ...(reason.id ? { id: reason.id } : {}),
        }),
        requestContext,
      );
    case 'conflict':
      return responseWithError(
        new CardError(message, { status: 409 }),
        requestContext,
      );
    // As the realm answers a write at a path that holds a resource.
    case 'already-exists':
      return responseWithError(
        new CardError(message, {
          status: 409,
          title: RESOURCE_ALREADY_EXISTS_TITLE,
          id: reason.id,
        }),
        requestContext,
      );
    case 'unprocessable':
      return responseWithError(
        new CardError(message, { status: 422 }),
        requestContext,
      );
    case 'too-early':
      // Named here: the status table `CardError` reads its title from has
      // no 425.
      return responseWithError(
        new CardError(message, { status: 425, title: 'Too Early' }),
        requestContext,
      );
    case 'card-write-refused':
      return responseWithError(
        cardWriteCardError(reason.error),
        requestContext,
      );
    case 'file-write-refused':
      return fileWriteRefusalResponse(reason.error, requestContext);
    case 'atomic-write-refused':
      return atomicWriteRefusedResponse(reason.refused, requestContext);
    case 'run-staged':
      return responseWithError(
        new CardError(message, { status: 406, id: reason.id }),
        requestContext,
      );
    case 'index-unavailable':
      return systemError({ requestContext, message });
    case 'connect-session-dead':
      return connectSessionDeadResponse(requestContext, reason.connectStatus);
    case 'rate-limited':
      return countRefusalResponse(
        requestContext,
        anonymousCountRefusal({
          kind: 'rate-limited',
          retryAfterSeconds: reason.retryAfterSeconds,
        }),
      );
    case 'count-unavailable':
      return countRefusalResponse(
        requestContext,
        anonymousCountRefusal({ kind: 'unavailable' }),
      );
    // Only the realm server sheds a search (its Limits step), and a realm
    // holds its routes to no limit, so no route of a realm answers this. It
    // has no `Retry-After`, as the realm server's 429 has: a realm that sheds
    // would answer as the realm server does (`searchShedResponse`).
    case 'overloaded':
      return responseWithError(
        new CardError(message, { status: 429 }),
        requestContext,
      );
    case 'operation-refused':
      return createResponse({
        body: JSON.stringify(errorsDocument(reason.error)),
        init: {
          status: reason.error.status,
          headers: { 'content-type': SupportedMimeType.CardJson },
        },
        requestContext,
      });
    case 'operations-refused':
      return operationsErrorResponse(reason.error, requestContext);
    case 'invalid-query':
      return createResponse({
        body: JSON.stringify(buildSearchErrorBody(message)),
        init: {
          status: 400,
          headers: {
            ...searchErrorHeaders(),
            ...(mediaType ? { 'content-type': mediaType } : {}),
          },
        },
        requestContext,
      });
    case 'invalid-capability-check':
      return createResponse({
        body: JSON.stringify(errorsDocument(reason.error), null, 2),
        init: {
          status: reason.error.status,
          headers: {
            'content-type': SupportedMimeType.JSON,
            'cache-control': 'no-store',
          },
        },
        requestContext,
      });
    case 'empty-lint-source':
      return createResponse({
        body: JSON.stringify({ error: message }),
        init: {
          status: 400,
          headers: { 'content-type': SupportedMimeType.JSON },
        },
        requestContext,
      });
    case 'invalid-automation-query':
      return createResponse({
        body: JSON.stringify({
          errors: [{ status: '400', detail: message }],
        }),
        init: {
          status: 400,
          headers: { 'content-type': SupportedMimeType.JSON },
        },
        requestContext,
      });
    case 'run-refused':
      return runErrorResponse(reason.error, requestContext);
    default: {
      let unknown: never = reason;
      throw new Error(`unknown refusal reason ${JSON.stringify(unknown)}`);
    }
  }
}

// An operations batch's refusal or failure, as the envelope answers it: its
// error document at its status. A batch is never HTTP-cached, and a refusal
// for a limit says when to come back as the header a client's backoff reads,
// as well as in `meta`.
export function operationsErrorResponse(
  error: OperationError,
  requestContext: RequestContext,
): Response {
  let retryAfterSeconds = error.meta?.retryAfterSeconds;
  return createResponse({
    body: JSON.stringify(errorsDocument(error), null, 2),
    init: {
      status: error.status,
      headers: {
        'content-type': SupportedMimeType.BoxelOperations,
        'cache-control': 'no-store',
        ...((error.status === 429 || error.status === 503) &&
        typeof retryAfterSeconds === 'number'
          ? { 'Retry-After': String(retryAfterSeconds) }
          : {}),
      },
    },
    requestContext,
  });
}

// A card write's refusal as the `CardError` the card routes answer it with:
// at its status and title, naming the card it is about. A
// refusal about a side-loaded card carries that card's resource in its
// `meta.included`, and names it rather than the card being written.
export function cardWriteCardError({
  status,
  title,
  detail,
  id,
  lid,
  included,
}: CardWriteError): CardError {
  let error = new CardError(detail, {
    status,
    ...(title !== undefined ? { title } : {}),
    ...(id ? { id } : {}),
    ...(lid ? { lid } : {}),
  });
  if (included) {
    error.meta = { included };
  }
  return error;
}

// A run route's JSON:API error, as the run routes answer theirs: a run reads
// its `code`.
function runErrorResponse(
  { status, code, title, detail }: RunRefusal,
  requestContext: RequestContext,
): Response {
  return createResponse({
    body: JSON.stringify({
      errors: [
        {
          status: String(status),
          code,
          ...(title ? { title } : {}),
          detail,
        },
      ],
    }),
    init: {
      status,
      headers: { 'content-type': SupportedMimeType.JSONAPI },
    },
    requestContext,
  });
}

// A file write's refusal, in the form its `FileWriteError` names: the
// realm's own `CardError`, a run's JSON:API error, or plain text.
function fileWriteRefusalResponse(
  error: FileWriteError,
  requestContext: RequestContext,
): Response {
  switch (error.as) {
    case 'error':
      return responseWithError(fileWriteCardError(error), requestContext);
    case 'run-error':
      return createResponse({
        body: JSON.stringify({
          errors: [
            {
              status: String(error.status),
              ...(error.code ? { code: error.code } : {}),
              title: error.title,
              detail: error.detail,
            },
          ],
        }),
        init: {
          status: error.status,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
        requestContext,
      });
    case 'text':
      return createResponse({
        body: error.detail,
        init: { status: error.status },
        requestContext,
      });
  }
}

// The realm's own error a file write refused with (`as: 'error'`), as the
// `CardError` the write routes answer it with.
export function fileWriteCardError({
  status,
  title,
  detail,
  meta,
}: Extract<FileWriteError, { as: 'error' }>): CardError {
  let error = new CardError(detail, {
    status,
    ...(title !== undefined ? { title } : {}),
  });
  if (meta) {
    error.meta = meta;
  }
  return error;
}

// An atomic batch's refusal, in the words `/_atomic` answers it with (see
// `AtomicWriteRefusal`).
function atomicWriteRefusedResponse(
  refused: AtomicWriteRefusal,
  requestContext: RequestContext,
): Response {
  switch (refused.as) {
    case 'errors':
      return createResponse({
        body: JSON.stringify({ errors: refused.errors }),
        init: {
          status: refused.status,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
        requestContext,
      });
    case 'card-error': {
      let error = new CardError(String(refused.body.detail ?? ''), {
        status: refused.status,
        ...(refused.title !== undefined ? { title: refused.title } : {}),
      });
      if (refused.retryAfterSeconds !== undefined) {
        error.meta = { retryAfterSeconds: refused.retryAfterSeconds };
      }
      return responseWithError(refused.body, error, requestContext);
    }
    case 'run-not-running':
      return createResponse({
        body: 'The automation run is not running',
        init: { status: 401 },
        requestContext,
      });
  }
}

// The response a refusal Disclose masked is given (see `disclose.ts`).
function shownResponse(
  shown: ShownAs,
  requestContext: RequestContext,
): Response {
  switch (shown.as) {
    case 'not-found':
      return responseWithError(
        new CardError(shownMessage(shown)!, {
          status: 404,
          id: shown.id,
        }),
        requestContext,
      );
    case 'sign-in':
      return authenticationRequiredResponse(requestContext);
    case 'discovery':
      return realmIdentityResponse(requestContext);
    default: {
      let unknown: never = shown;
      throw new Error(`unknown refusal mask ${JSON.stringify(unknown)}`);
    }
  }
}

// What a realm with a policy tells a call that authenticated nobody and that
// nothing admitted: to authenticate, in the form the route's own refusals
// take (an `actor-required` error). A caller the policy admitted without a
// session is told the same wherever no grant admits what it asked for,
// including a target that isn't there, so the answer is the same for a path
// that names a card and one that names nothing.
export function authenticationRequiredResponse(
  requestContext: RequestContext,
): Response {
  return createResponse({
    body: JSON.stringify(errorsDocument(AUTHENTICATION_REQUIRED), null, 2),
    init: {
      status: 401,
      headers: {
        'content-type': SupportedMimeType.JSONAPI,
        'X-Boxel-Realm-Url': requestContext.disclosure.realmURL,
      },
    },
    requestContext,
  });
}

// The realm-identity answer: the headers `createResponse` stamps on every
// response and nothing else. It is what a discovery probe reads, and what a
// `HEAD` falls back to whenever it is not answering a read.
export function realmIdentityResponse(
  requestContext: RequestContext,
): Response {
  return createResponse({ init: { status: 200 }, requestContext });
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
  shown?: ShownAs;
}

// The inverse of `httpResponseFor`, for tests: the refusal a response words,
// or undefined for a response that is no refusal of the mapper's. Reasons the
// wording does not tell apart read as the first of them: a 401
// `invalid_token` is `token-refused` (the route map and assume-user refusals
// are worded the same), and a 403 `insufficient_scope` is
// `insufficient-scope` (the ceiling's is worded the same, with its own scope
// list). The sign-in mask reads as the authentication refusal it masks. Never
// a `400`, `404`, `409`, `422`, `425`, `500` or `200`: those are worded as the
// route words a malformed or missing target, its own errors, a failure, or
// the realm-identity answer, which the mapper gives the same bytes for (the
// not-found and discovery masks, the index being unavailable) but cannot tell
// from a route's own answer.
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
    let parsed = parseJSON(body) as
      | {
          errors?: {
            code?: unknown;
            detail?: unknown;
            meta?: { retryAfterSeconds?: unknown; connectStatus?: unknown };
          }[];
        }
      | undefined;
    let error = parsed?.errors?.[0];
    if (!error || parsed?.errors?.length !== 1) {
      return undefined;
    }
    let message = typeof error.detail === 'string' ? error.detail : undefined;
    if (
      response.status === 401 &&
      error.code === AUTHENTICATION_REQUIRED.code
    ) {
      return {
        reason: { code: 'authentication-required' },
        shown: { as: 'sign-in' },
      };
    }
    let retryAfterSeconds = error.meta?.retryAfterSeconds;
    if (
      response.status === 429 &&
      error.code === 'rate-limited' &&
      typeof retryAfterSeconds === 'number'
    ) {
      return { reason: { code: 'rate-limited', retryAfterSeconds } };
    }
    if (response.status === 503 && error.code === 'rate-limit-unavailable') {
      return { reason: { code: 'count-unavailable' } };
    }
    let connectStatus = error.meta?.connectStatus;
    if (
      response.status === 401 &&
      error.code === CONNECT_SESSION_DEAD &&
      (connectStatus === 'sign-in-again' || connectStatus === 'signed-out')
    ) {
      return { reason: { code: 'connect-session-dead', connectStatus } };
    }
    if (response.status !== 403) {
      return undefined;
    }
    if (
      error.code === 'archived' &&
      response.headers.get('x-boxel-realm-archived') === 'true'
    ) {
      return { reason: { code: 'archived' }, message };
    }
    if (
      error.code === 'not-a-direct-writer' ||
      error.code === 'render-credential-unavailable'
    ) {
      return { reason: { code: error.code }, message };
    }
    if (error.code === 'run-write-not-staged') {
      return { reason: { code: 'run-write-not-staged' }, message };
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

// The 401 for a connect session the realm no longer accepts (ADR 052).
export function connectSessionDeadResponse(
  requestContext: RequestContext,
  connectStatus: 'sign-in-again' | 'signed-out',
): Response {
  return createResponse({
    body: JSON.stringify({
      errors: [
        {
          status: '401',
          code: CONNECT_SESSION_DEAD,
          title: 'This connect session is no longer valid',
          meta: { connectStatus },
        },
      ],
    }),
    init: {
      status: 401,
      headers: { 'content-type': SupportedMimeType.JSONAPI },
    },
    requestContext,
  });
}
