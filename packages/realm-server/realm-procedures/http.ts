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
// with the resource's challenge. A search's own refusals (a named query's
// refusal, a malformed query) are answered with the search's error bodies.
// Nothing here logs: a refusal is logged where it is decided.

import { STATUS_CODES } from 'http';
import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import {
  buildSearchErrorResponse,
  logger,
  param,
  query,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { errorsDocument } from '@cardstack/runtime-common/card-operations';
import {
  ClearFailed,
  ProcedureFailure,
  type Executed,
  type ProcedureFailureStatus,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { ChallengeWording } from '@cardstack/runtime-common/realm-procedures/http';
import {
  isRefusal,
  type Refusal,
  type RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  requesterOfRequest,
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForForbiddenRequest,
  sendResponseForNotFound,
  sendResponseForUnauthorizedRequest,
  sendResponseForUnprocessableEntity,
  searchShedResponse,
  setContextResponse,
} from '../middleware/index.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { nameRoute, standsInFor, tagGuard } from '../lib/route-guards.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';
import type { ClearHost } from './clear.ts';
import type { ServerClearance, Target } from './clearance.ts';
import { searchShedding } from './limits.ts';
import type {
  AdmittedRequester,
  ServerCallers,
  ServerProcedure,
} from './procedure.ts';
import { execute, type RealmServerDeps } from './server.ts';

const log = logger('realm-server');

export async function answerRefusal(
  ctxt: Koa.Context,
  refusal: Refusal,
  challenge?: ChallengeWording,
): Promise<void> {
  let { reason, message } = refusal;
  // Only a realm masks a refusal (Disclose) or refuses for want of its index
  // or of an anonymous caller's budget; the realm server's Clear and its
  // procedures make none of these, so one here is a wiring fault.
  if (refusal.shown) {
    throw new Error(
      `the realm server has no answer for a refusal shown as ${refusal.shown.as}`,
    );
  }
  switch (reason.code) {
    // Only a realm admits a connect session; a dead one here is answered as
    // the credential it can't accept.
    case 'authentication-required':
    case 'connect-session-dead':
      await sendResponseForUnauthorizedRequest(ctxt, message);
      return;
    case 'forbidden':
    case 'not-a-direct-writer':
    case 'run-write-not-staged':
    case 'archived':
    case 'render-credential-unavailable':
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
    // A workspace at an endpoint that exists is the route's own 400, which
    // boxel-cli reads the existing realm's URL from.
    case 'invalid-input':
    case 'already-exists':
      await sendResponseForBadRequest(ctxt, message);
      return;
    case 'not-found':
      await sendResponseForNotFound(ctxt, message);
      return;
    case 'conflict':
      await sendResponseForError(ctxt, 409, 'Conflict', message);
      return;
    case 'unprocessable':
      await sendResponseForUnprocessableEntity(ctxt, message);
      return;
    case 'too-early':
      await sendResponseForError(ctxt, 425, 'Too Early', message);
      return;
    case 'operation-refused':
      await setContextResponse(
        ctxt,
        new Response(JSON.stringify(errorsDocument(reason.error)), {
          status: reason.error.status,
          headers: { 'content-type': SupportedMimeType.CardJson },
        }),
      );
      return;
    case 'invalid-query':
      await setContextResponse(ctxt, buildSearchErrorResponse(message));
      return;
    // A search the admission gate shed (`searchShedding`), answered as the
    // search middleware answers one.
    case 'overloaded':
      await setContextResponse(ctxt, searchShedResponse(message));
      return;
    case 'run-staged':
    case 'card-write-refused':
    case 'file-write-refused':
    case 'operations-refused':
    case 'atomic-write-refused':
    case 'index-unavailable':
    case 'rate-limited':
    case 'count-unavailable':
    case 'invalid-capability-check':
    case 'empty-lint-source':
    case 'not-a-run':
    case 'invalid-automation-query':
    case 'run-refused':
      throw new Error(
        `the realm server has no answer for a refusal of reason ${reason.code}`,
      );
    default: {
      let unknown: never = reason;
      throw new Error(`unknown refusal reason ${JSON.stringify(unknown)}`);
    }
  }
}

// The reason phrase a status a procedure fails with is answered with: the
// server's own for the statuses its procedures word failures with, and
// otherwise the standard one, or a generic one for a status that has none.
const FAILURE_STATUS_TEXT: Partial<Record<ProcedureFailureStatus, string>> = {
  500: 'System Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

function failureStatusText(status: ProcedureFailureStatus): string {
  return (
    FAILURE_STATUS_TEXT[status] ?? STATUS_CODES[status] ?? `HTTP ${status}`
  );
}

// The answer for a failure the work threw (ADR 055 §1.3): its status, and
// its message as the server's usual error body. The work reported it where
// it decided it, so it isn't reported again.
export async function answerFailure(
  ctxt: Koa.Context,
  failure: ProcedureFailure,
): Promise<void> {
  await sendResponseForError(
    ctxt,
    failure.status,
    failureStatusText(failure.status),
    failure.message,
  );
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

// What a route reads of its request and writes as its answer, around the
// procedure `serve` runs: the codec that is the whole of a route's own code
// (ADR 055 §1.1).
export interface ServeCodec<I, O, R extends Requester, D = ClearHost> {
  // What the call is about, read before Clear (`callerTarget`,
  // `realmTarget`), from the request and the deps `serve` was given (`D`,
  // what Clear reads unless the codec asks for more). A target that is
  // malformed or that this server doesn't hold is a refusal
  // (`invalid-input`, `not-found`), answered as the route's own 400 or 404.
  target(
    ctxt: Koa.Context,
    deps: D,
  ): Target | Refusal | Promise<Target | Refusal>;
  // The rest of the input, decoded only once Clear admits the call.
  input(ctxt: Koa.Context): Promise<I | Refusal>;
  // The answer for a result.
  encode(
    ctxt: Koa.Context,
    result: O,
    clearance: ServerClearance<R>,
  ): Promise<void>;
  // How a failure in the work that it didn't word as a `ProcedureFailure`
  // (a Matrix server or a database that can't be read) is answered, 503,
  // and logged: the caller only by pseudonym, the error only in Sentry (ADR
  // 011, ADR 054). A route whose failures Koa answers 500 leaves it out, and
  // its failures to clear escape the same way, so the route answers every
  // failure as it did before it moved (ADR 055 §1.5).
  failure?: { answer: string; log: string };
}

// Reports a call that failed outright, whose caller is told only to try
// again: the log line names the caller only by pseudonym and holds none of
// the error's text, which goes to Sentry alone (ADR 011, ADR 054). A failure
// to clear is reported as the error Clear met.
export function reportFailure(
  channel: { error(message: string): void },
  line: string,
  cause: unknown,
): void {
  channel.error(`${line}; the error is in Sentry`);
  Sentry.captureException(cause instanceof ClearFailed ? cause.cause : cause);
}

// The target of a call that names nothing but its caller.
export const callerTarget = (): Target => ({ kind: 'caller' });

// The target of a service's call, which is about the server itself.
export const serverTarget = (): Target => ({ kind: 'server' });

// The target of a call that names one realm, read by `extract` from the
// query or the body: a realm URL, normalised to its registered form (no
// query or fragment, one trailing slash). A value that is no realm URL is
// refused `invalid-input`, and a realm `realm_registry` doesn't list
// `not-found`, before Clear runs; each is answered as the route's own 400 or
// 404, naming the caller the request identified.
export function realmTarget(
  extract: (ctxt: Koa.Context) => unknown | Promise<unknown>,
): (ctxt: Koa.Context, deps: ClearHost) => Promise<Target | Refusal> {
  return async (ctxt, { dbAdapter }) => {
    let found = await registeredRealm(dbAdapter, await extract(ctxt));
    if ('refused' in found) {
      return targetRefusal(ctxt, found.refused, found.message);
    }
    return found;
  };
}

// The realm a call names, as `realm_registry` records it, or why it names
// none: a value that is no realm URL, or a realm the registry doesn't list.
// The one lookup a one-realm target named by its caller is read with, over
// HTTP (`realmTarget`) and from `/mcp` alike.
export async function registeredRealm(
  dbAdapter: ClearHost['dbAdapter'],
  named: unknown,
): Promise<
  | Extract<Target, { kind: 'realm' }>
  | { refused: RefusalReason; message: string }
> {
  let realmURL =
    typeof named === 'string' ? normalizeRealmURL(named) : undefined;
  if (!realmURL) {
    return {
      refused: { code: 'invalid-input' },
      message: `Invalid realm URL supplied: ${String(named)}`,
    };
  }
  let realm = realmURL.href;
  return (
    (await registeredRealmTarget(dbAdapter, realm)) ?? {
      refused: { code: 'not-found', id: realm },
      message: `Realm not found: ${realm}`,
    }
  );
}

// The target of a call about `realm`, a realm URL in its registered form, as
// `realm_registry` records it; undefined where it records no such realm.
export async function registeredRealmTarget(
  dbAdapter: ClearHost['dbAdapter'],
  realm: string,
): Promise<Extract<Target, { kind: 'realm' }> | undefined> {
  let [row] = (await query(dbAdapter, [
    `SELECT id, disk_id, kind FROM realm_registry WHERE url =`,
    param(realm),
  ])) as { id: string; disk_id: string; kind: string }[];
  if (!row) {
    return undefined;
  }
  return {
    kind: 'realm',
    realm,
    registry: { id: row.id, diskId: row.disk_id, kind: row.kind },
  };
}

// The target of a call about `realm`: the realm as `realm_registry` lists it,
// or else named by its URL alone, as a realm of `unlisted` kind. Clear reads
// only a realm's permission rows, so one the registry doesn't list is still
// judged by them; where it has none, the caller is refused as one without
// permission.
export async function listedOrNamedRealmTarget(
  dbAdapter: ClearHost['dbAdapter'],
  realm: string,
  unlisted: 'unregistered' | 'mounted' = 'unregistered',
): Promise<Extract<Target, { kind: 'realm' }>> {
  return (
    (await registeredRealmTarget(dbAdapter, realm)) ?? {
      kind: 'realm',
      realm,
      registry: { id: realm, diskId: '', kind: unlisted },
    }
  );
}

// A refusal of the call's target, or of its input, read from the request,
// naming the caller the request identified.
export function targetRefusal(
  ctxt: Koa.Context,
  reason: RefusalReason,
  message: string,
): Refusal {
  let requester = requesterOfRequest(ctxt);
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester,
    ...(requester.kind === 'user' ? { effectiveUser: requester.bearer } : {}),
    message,
  };
}

// The realm server's HTTP adapter over a procedure (ADR 055 §1.1, §1.5):
// Identify has run (`jwtMiddleware` put the requester on the request), so
// this reads the target, runs the procedure through `execute`,
// which clears the call, sheds a search under load (`searchShedding`) and
// decodes the input after, and answers the result
// or the refusal through the one mapper. A throw from Clear is answered as
// a check that didn't run; a `ProcedureFailure` the work throws with its own
// status and words; any other throw from the work as the route's own
// failure. The handler carries the `cleared` guard tag, with what Clear
// admits by, so the refusal matrix lists the route by its posture.
//
// `server` is the realm server's deps (`RealmServerDeps`), or in a test at
// least what Clear reads, the OAuth resource's challenge and what the
// procedure declares.
export function serve<
  I,
  O,
  C extends ServerCallers = 'user',
  H extends Partial<RealmServerDeps> = RealmServerDeps,
  D = ClearHost,
>(
  procedure: ServerProcedure<I, O, C, H>,
  server: ClearHost &
    Pick<RealmServerDeps, 'oauthResource'> &
    NoInfer<H> &
    NoInfer<D>,
  codec: ServeCodec<I, O, AdmittedRequester<C>, D>,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let challenge = server.oauthResource?.challenge;
  let handler = async function (ctxt: Koa.Context, _next: Koa.Next) {
    // Read first: a route wired without the middleware that identifies its
    // caller has a wiring fault, and throws as one.
    let requester = requesterOfRequest(ctxt);
    // The caller only by pseudonym, and the error only in Sentry (ADR 011,
    // ADR 054).
    let caller =
      requester.kind === 'user'
        ? `user ${pseudonym(requester.bearer)}`
        : `a ${requester.kind} caller`;
    // Reading the target is part of clearing the call: a throw there (a
    // `realm_registry` that can't be read) is answered as Clear's own.
    let couldNotClear = async (cause: unknown) => {
      if (!codec.failure) {
        throw cause;
      }
      reportFailure(
        log,
        `could not clear ${procedure.descriptor.name} for ${caller}`,
        cause,
      );
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        'This request could not be checked. Try again.',
      );
    };
    let target: Target | Refusal;
    try {
      target = await codec.target(ctxt, server);
    } catch (e: unknown) {
      await couldNotClear(e);
      return;
    }
    if (isRefusal(target)) {
      await answerRefusal(ctxt, target, challenge);
      return;
    }
    let executed: Executed<O, ServerClearance<AdmittedRequester<C>>>;
    try {
      executed = await execute(
        server,
        procedure,
        {
          requester,
          target,
          input: () => codec.input(ctxt),
          transport: 'http',
        },
        searchShedding(ctxt),
      );
    } catch (e: unknown) {
      if (e instanceof ClearFailed) {
        await couldNotClear(codec.failure ? e : e.cause);
        return;
      }
      if (e instanceof ProcedureFailure) {
        await answerFailure(ctxt, e);
        return;
      }
      if (!codec.failure) {
        throw e;
      }
      reportFailure(log, `could not ${codec.failure.log} of ${caller}`, e);
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        codec.failure.answer,
      );
      return;
    }
    if (isRefusal(executed)) {
      await answerRefusal(ctxt, executed, challenge);
      return;
    }
    await codec.encode(ctxt, executed.result, executed.clearance);
  };
  // What Clear admits by: the descriptor's level, target and posture, and
  // whether the route admits OAuth callers, under the `cleared` guard tag
  // the refusal matrix reads. The procedure's name is left out of it, so two
  // procedures cleared alike share a posture, and is the route's name
  // instead, which an OAuth controller matches a scope's route map against.
  let { descriptor } = procedure;
  return nameRoute(
    tagGuard(handler, {
      guard: 'cleared',
      options: {
        level: descriptor.level,
        target: descriptor.target,
        ...descriptor.posture,
        admitsOAuthTokens: server.oauthResource !== undefined,
      },
    }),
    { name: descriptor.name },
  );
}

// A route `serve` runs whose failures no one worded for the caller (a
// database that can't be read) are answered as the route answered them
// before it moved: `answer` writes the route's own error and logs its own
// line. Its codec leaves `failure` out, so `serve` throws each such failure
// to here. The handler carries `serve`'s `cleared` tag and its name.
export function answeringFailures(
  served: (ctxt: Koa.Context, next: Koa.Next) => Promise<void>,
  answer: (ctxt: Koa.Context, error: unknown) => Promise<void>,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let handler = async function (ctxt: Koa.Context, next: Koa.Next) {
    try {
      await served(ctxt, next);
    } catch (error: unknown) {
      await answer(ctxt, error);
    }
  };
  return standsInFor(served, handler);
}
