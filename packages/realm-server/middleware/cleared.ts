// The middleware that clears a realm-server route's caller: it takes the
// requester the identifying middleware built (`jwtMiddleware`), reads what
// the call is about with the route's target reader, runs the realm server's
// Clear (`realm-procedures/clear.ts`), and answers a refusal through the
// realm server's mapper (`realm-procedures/http.ts`). A call Clear admits
// goes on with its clearance on the request, which the route's adapter reads
// with `clearanceOfRequest` and hands the procedure.
//
// A target reader reads only what names the target (a realm's URL, from the
// query or the body), and answers a target that doesn't exist itself: the
// rest of the body is decoded after Clear, by the adapter (ADR 055 §1.1,
// ADR 056 §1.5).
//
// A throw while reading the target or clearing the call, such as a database
// that can't be read, is answered 503 and reported to Sentry, as an adapter
// answers a throw from its procedure: the caller is told to try again, never
// refused for a check that didn't run.

import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import { logger, param, query } from '@cardstack/runtime-common';
import type { ChallengeWording } from '@cardstack/runtime-common/realm-procedures/http';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { clear, type ClearHost } from '../realm-procedures/clear.ts';
import type {
  ServerClearance,
  ServerOutcome,
  Target,
} from '../realm-procedures/clearance.ts';
import { answerRefusal } from '../realm-procedures/http.ts';
import type { ServerDescriptor } from '../realm-procedures/procedure.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { tagGuard } from '../lib/route-guards.ts';
import {
  requesterOfRequest,
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForNotFound,
} from './index.ts';

const log = logger('realm-server');

// What `cleared` needs: Clear's host, and the challenge an OAuth refusal is
// worded with, where the route admits OAuth callers.
export interface ClearedDeps extends ClearHost {
  oauthResource?: ClearHost['oauthResource'] & {
    challenge: ChallengeWording;
  };
}

// Reads the target a call names, or answers the request itself and returns
// undefined when it names none that exists.
export type TargetReader = (
  ctxt: Koa.Context,
  deps: ClearHost,
) => Promise<Target | undefined>;

const CLEARANCE_STATE = 'serverClearance';

export function cleared(
  descriptor: ServerDescriptor,
  deps: ClearedDeps,
  readTarget: TargetReader,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    // Read first: a route wired without the middleware that identifies its
    // caller has a wiring fault, and throws as one.
    let requester = requesterOfRequest(ctxt);
    let outcome: ServerOutcome<Requester>;
    try {
      let target = await readTarget(ctxt, deps);
      if (!target) {
        return;
      }
      outcome = await clear<Requester>(
        requester,
        descriptor,
        target,
        deps,
        'http',
      );
    } catch (e: unknown) {
      // The caller only by pseudonym, and the error only in Sentry (ADR 011,
      // ADR 054).
      let caller =
        requester.kind === 'user'
          ? `user ${pseudonym(requester.bearer)}`
          : `a ${requester.kind} caller`;
      log.error(
        `could not clear ${descriptor.name} for ${caller}; the error is in Sentry`,
      );
      Sentry.captureException(e);
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        'This request could not be checked. Try again.',
      );
      return;
    }
    if (isRefusal(outcome)) {
      await answerRefusal(ctxt, outcome, deps.oauthResource?.challenge);
      return;
    }
    (ctxt.state as Record<string, unknown>)[CLEARANCE_STATE] = {
      descriptor: descriptor.name,
      clearance: outcome,
    };
    await next();
  };
  // What Clear admits by: the descriptor's level, target and posture, and
  // whether the route admits OAuth callers. The operation's name is left
  // out, so two operations cleared alike share a posture.
  return tagGuard(guard, {
    guard: 'cleared',
    options: {
      level: descriptor.level,
      target: descriptor.target,
      ...descriptor.posture,
      admitsOAuthTokens: deps.oauthResource !== undefined,
    },
  });
}

// The clearance `cleared` granted the request, for the operation
// `descriptor` names. `R` is the requester its posture admits: a user,
// unless the posture opens the route to callers with no credential. Throws
// on a route that was never cleared, or cleared for another operation, since
// either is a wiring fault.
export function clearanceOfRequest<R extends Requester = UserRequester>(
  ctxt: Koa.Context,
  descriptor: ServerDescriptor,
): ServerClearance<R> {
  let state = (ctxt.state as Record<string, unknown>)[CLEARANCE_STATE] as
    | { descriptor: string; clearance: ServerClearance }
    | undefined;
  if (!state) {
    throw new Error(`the request was never cleared for ${descriptor.name}`);
  }
  if (state.descriptor !== descriptor.name) {
    throw new Error(
      `the request was cleared for ${state.descriptor}, not ${descriptor.name}`,
    );
  }
  return state.clearance as ServerClearance<R>;
}

// The target of a call that names nothing but its caller.
export const callerTarget: TargetReader = async () => ({ kind: 'caller' });

// The target of a call that names one realm, read by `extract` from the
// query or the body: a realm URL, normalised to its registered form (no
// query or fragment, one trailing slash). A value that is no realm URL is
// answered 400, and a realm `realm_registry` doesn't list 404, before Clear
// runs.
export function realmTarget(
  extract: (ctxt: Koa.Context) => unknown | Promise<unknown>,
): TargetReader {
  return async (ctxt, { dbAdapter }) => {
    let named = await extract(ctxt);
    let realmURL =
      typeof named === 'string' ? normalizeRealmURL(named) : undefined;
    if (!realmURL) {
      await sendResponseForBadRequest(
        ctxt,
        `Invalid realm URL supplied: ${String(named)}`,
      );
      return undefined;
    }
    let realm = realmURL.href;
    let [row] = (await query(dbAdapter, [
      `SELECT id, disk_id, kind FROM realm_registry WHERE url =`,
      param(realm),
    ])) as { id: string; disk_id: string; kind: string }[];
    if (!row) {
      await sendResponseForNotFound(ctxt, `Realm not found: ${realm}`);
      return undefined;
    }
    return {
      kind: 'realm',
      realm,
      registry: { id: row.id, diskId: row.disk_id, kind: row.kind },
    };
  };
}
