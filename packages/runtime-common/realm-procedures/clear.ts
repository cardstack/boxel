// A realm's Clear (ADR 056 §1.1): the one place a realm admits or refuses a
// call, as a free function over the realm (`RealmClearHost`), so it reads the
// realm only through the host's surface and never a `Request`. It takes the
// caller as their transport identified them (a Requester), never a
// credential, the descriptor of the operation the call runs, and the URL the
// call names (`RealmTarget`).
//
// It runs every check in one fixed order, which the refusal matrix records:
// run admission as one unit; connect-session admission; OAuth admission (lookup, route map, scope,
// ceiling, assume-user); the run-write gate; the capture-URL token or the
// ACL, whose decision is recorded; the archived seal; policy and anonymous
// admission for a caller the ACL declined; a non-reader's `HEAD`; the index
// being available; the read question of a `HEAD` answered with a read's
// headers; the anonymous budget; a run's staged write, which only a run
// acting as a direct writer may make; a route only a run may call being
// called by such a run; the write lane of a route that asks about writes
// under a read; and the session of a route that reads who is looking. It
// answers with the clearance
// the call runs under, or with a refusal as a value, never a response (ADR
// 056 §1.2).
//
// The realm builds the host for one call (`Realm.#clearHost`): over HTTP,
// from the facts its pipeline read of the request, among them the facts of
// the route the request names and what anonymous admission reads of it;
// through `/mcp`, from the operation's descriptor and the URL its input
// names. What a step learns about the caller it records on the
// call's draft, which the clearance is minted from.

import type { RequestContext, RouteFacts } from '../realm.ts';
import { ArchivedRealmError, type AnonymousRouteOptions } from '../router.ts';
import type { DecisionEntry } from './access-decision.ts';
import {
  clearanceFrom,
  refusalOf,
  runRequester,
  type Clearance,
  type ClearanceDraft,
  type WriteLane,
} from './clearance.ts';
import type { Level, Transport } from './contract.ts';
import type { RealmDescriptor, RealmTarget } from './procedure.ts';
import { declined, isRefusal, type Refusal } from './refusal.ts';
import type { CaptureRequester, Requester } from './requester.ts';

// What a realm's Clear reads of the realm, for one call. What a step needs
// of an HTTP call's request, the HTTP side that builds the host reads into
// values before Clear, so Clear reads values alone.
export interface RealmClearHost {
  // How the call's log lines name it.
  label: DecisionEntry;
  // An HTTP call carrying a run token, which is admitted as the run or
  // refused.
  automation: boolean;
  // Whether a URL an `/mcp` call names is in this realm.
  inRealm(url: string): boolean;
  // The path a URL in this realm names, as its refusals name it.
  localPath(url: string): string;
  // Opens the call: its request context, with the caller Identify found
  // and the draft Clear's steps record on.
  open(requester: Requester): Promise<RequestContext>;
  // The call is decided: its draft is done with.
  close(context: RequestContext): void;
  // Records what a step learned about the caller, on the draft and on the
  // request context the routes read.
  record(context: RequestContext, facts: ClearanceDraft): void;
  draft(context: RequestContext): ClearanceDraft;
  // Admits a run-token call to `url` as its run, or answers its refusal.
  admitRun(
    requester: Requester,
    url: string,
    context: RequestContext,
    level: Level,
  ): Promise<NonNullable<RequestContext['automationRun']> | Refusal>;
  // The facts of the route that answers the call, which depend on whether
  // its run, once admitted, writes here.
  route(context: RequestContext): RouteFacts;
  // Admits a connect session (ADR 052) as the visitor it names, or refuses it
  // as dead. A call presenting anything else is left alone.
  admitConnectSession(
    requester: Requester,
    context: RequestContext,
  ): Promise<Refusal | undefined>;
  admitOAuthCaller(
    requester: Requester,
    context: RequestContext,
    dispatch: RouteFacts,
    level: Level,
  ): Refusal | undefined;
  // The user a capture-URL token names, where it authorizes this call.
  capturedAs(
    capture: CaptureRequester,
    context: RequestContext,
  ): Promise<string | undefined>;
  // Records the ACL's verdict, or answers the refusal of a credential the
  // realm cannot accept.
  recordCoarsePermission(
    context: RequestContext,
    level: Level,
    dispatch: RouteFacts,
  ): Promise<Refusal | undefined>;
  isSealed(dispatch: RouteFacts): Promise<boolean>;
  headForNonReader(context: RequestContext): Promise<Refusal | undefined>;
  admitsDespiteCoarseRefusal(
    context: RequestContext,
    dispatch: RouteFacts,
  ): Promise<boolean>;
  refusalUnderPolicy(
    url: string,
    dispatch: RouteFacts,
    level: Level,
    context: RequestContext,
  ): Promise<Refusal | undefined>;
  // The read question a `HEAD` asks (`RouteOptions.headAsksRead`): nothing
  // for a caller who may read, or whom the realm's policy or its anonymous
  // admission to `anonymous`'s operations admits, with the ACL's refusal
  // recorded; the discovery answer, as a refusal, for anyone else.
  headAsksRead(
    context: RequestContext,
    anonymous: AnonymousRouteOptions,
  ): Promise<Refusal | undefined>;
  // The call's write lane (`RouteOptions.settlesWriteLane`): the ACL asked
  // again at write, the realm's policy and anonymous admission judging what
  // it declines. Asking records whom it judged, which a call Clear admitted
  // as a public read may not have judged yet.
  settleWriteLane(context: RequestContext): Promise<WriteLane>;
  // Vouches for the call's session (`RouteOptions.vouchesSession`):
  // records its user as the call's principal where the realm vouches for
  // it, and nothing where it doesn't.
  vouchSession(context: RequestContext): Promise<void>;
  // The refusal when the realm's index is not available.
  indexUnavailable(context: RequestContext): Refusal | undefined;
  // The refusal of a caller admitted without a session whose address has no
  // budget left (see `AnonymousAdmission.callerFor`).
  turnedAway(context: RequestContext): Refusal | undefined;
  // Holds the clearance granted for the call's context.
  grant(context: RequestContext, clearance: Clearance): void;
  warn(message: string): void;
  realmURL: string;
}

export async function clearRealmCall(
  identified: Requester,
  descriptor: RealmDescriptor,
  target: RealmTarget,
  transport: Transport,
  host: RealmClearHost,
): Promise<Clearance | Refusal> {
  // An `/mcp` call names its URL apart from any request, so it is held to
  // this realm here, as a request's URL is by the router that handed it in.
  if (transport === 'mcp' && !host.inRealm(target.url)) {
    throw new Error(`${target.url} is not in the realm ${host.realmURL}`);
  }
  // A capture-URL token is judged at its own step, below. Every other step
  // judges the call as whoever its other credential identifies.
  let capture = identified.kind === 'capture' ? identified : undefined;
  let requester = capture ? capture.presented : identified;
  let isLocal = requester.kind === 'realm-internal';
  let { automation, label } = host;
  let { level } = descriptor;
  let context = await host.open(requester);
  let capturedAs: string | undefined;
  try {
    if (automation) {
      let admitted = await host.admitRun(requester, target.url, context, level);
      if (isRefusal(admitted)) {
        return admitted;
      }
      host.record(context, { automationRun: admitted });
    }
    // The route that answers, which reads the context the run admission
    // filled.
    let dispatch = host.route(context);
    // A connect session is admitted, or refused as dead, before the OAuth,
    // ACL and policy checks judge the call, so a dead one is never answered
    // as nobody, even where the realm lets anyone read (ADR 052). A route
    // that answers without credentials is not asked: the exchange admits any
    // caller, and the disconnect checks its own session (ADR 056 §1.3).
    if (!isLocal && !automation && !dispatch.answersWithoutCredentials) {
      let dead = await host.admitConnectSession(requester, context);
      if (dead) {
        return dead;
      }
    }
    if (!isLocal && !automation && !context.connectSession) {
      let oauthRefusal = host.admitOAuthCaller(
        requester,
        context,
        dispatch,
        level,
      );
      if (oauthRefusal) {
        return oauthRefusal;
      }
    }
    // A run's writes are staged, never written to the realm while it runs
    // (ADR 027 §1.2), so a run's write reaches only a route that stages it,
    // or one that answers why it can't (a card or file removal). Any other
    // route that would change the realm refuses the run here.
    let run = context.automationRun;
    if (run && level === 'write' && !dispatch.posture.takesRunWrites) {
      host.warn(
        `run-token call ${label.call} refused: run ${run.runId} wrote through a route that doesn't stage its writes`,
      );
      // Refused before the permission check records whom the run acts as,
      // so the refusal carries the run and that person itself.
      return refusalOf(
        context,
        level,
        declined(
          'authorization',
          "An automation run's writes are staged until the run commits them together, and this route doesn't stage its write",
          { requester: runRequester(run), effectiveUser: run.actsAs },
        ),
      );
    }
    if (!isLocal) {
      // A capture-URL token (`?token=` on a `_capture/` GET) authorizes
      // exactly this call without an Authorization header — the door for
      // fetches the host's auth service worker cannot reach (`<object>`/
      // `<embed>` loads, top-level navigations). A missing or failing token
      // falls through to the normal permission check, so a public realm still
      // serves and a private realm still 401s the usual way. Identify reads
      // one only off a call that carries no run token: a run's call is judged
      // as the run's identity alone (ADR 026 §1.5).
      let captureTokenUser = capture
        ? await host.capturedAs(capture, context)
        : undefined;
      if (captureTokenUser !== undefined) {
        capturedAs = captureTokenUser;
        host.record(context, {
          authenticatedUser: captureTokenUser,
          coarseAllowed: true,
        });
      } else {
        let refused = await host.recordCoarsePermission(
          context,
          level,
          dispatch,
        );
        if (refused) {
          return refused;
        }
      }
      // An archived realm is sealed for everyone, owner included: once a
      // caller is authorized, every external content request is
      // short-circuited with 403 (archived). The seal applies only to a
      // caller the ACL allowed, so a caller the ACL refuses gets its normal
      // 401/403 rather than being told the realm is archived — only callers
      // who could otherwise reach the content see the sealed response. In a
      // realm with a policy, a caller the policy judges is admitted after
      // routing (below), and meets the seal only once the realm would run
      // something a grant admits them to. A public realm's readers are
      // allowed by the ACL, so they do see the seal (the realm's existence is
      // already public). The seal is method-agnostic, so reads and writes are
      // blocked by this one check. The realm's public operational endpoints
      // stay reachable while archived: the `_readiness-check` health probe
      // (so health checks don't read an archived realm as down) and
      // `_session` (so authentication still works). A call passes by the
      // dispatch that answers it, not by its path (see
      // `RouteFacts.posture.operationalEndpoint`), and a bare health probe that
      // sends no `Accept` header passes too. The archive-management endpoints
      // live on the realm SERVER router and never reach this boundary, so
      // they stay reachable.
      //
      // A `HEAD` passes the ACL whoever sends it, so its passing shows
      // nothing about the caller. It meets the seal only from a caller who
      // may read the realm. Anyone else gets the discovery answer, which is
      // what their `HEAD` of any path gets from the realm while it is active,
      // unless a policy grant admits them to a card there, so the answer does
      // not say whether the realm is archived. It is given here rather than
      // by the route: a route that would answer this caller with a read a
      // grant admits would then run that read in a sealed realm.
      if (context.coarseAllowed && (await host.isSealed(dispatch))) {
        if (label.method === 'HEAD') {
          let discovery = await host.headForNonReader(context);
          if (discovery) {
            return discovery;
          }
        }
        return refusalOf(
          context,
          level,
          declined('archived', `Realm ${host.realmURL} is archived`),
        );
      }
    }
    // The terminal assertion: nothing reaches a handler with the ACL's
    // refusal on it unless its route consumes that outcome, so a route that
    // says nothing is refused exactly as the ACL would have refused it. A
    // refusal of administration is never consumed, whichever route the call
    // lands on: administration is the ACL's alone to grant.
    if (context.coarseAllowed === false) {
      if (
        !dispatch.posture.consumesCoarseOutcome ||
        level === 'administer' ||
        !(await host.admitsDespiteCoarseRefusal(context, dispatch))
      ) {
        let answer = await host.refusalUnderPolicy(
          target.url,
          dispatch,
          level,
          context,
        );
        if (answer) {
          return answer;
        }
        return refusalOf(
          context,
          level,
          context.coarseRefusal ??
            declined(
              'authorization',
              'Insufficient permissions to perform this action',
            ),
        );
      }
      // An admitted caller meets the archived seal where the realm would run
      // something a grant admits them to, and nowhere before, so one no grant
      // admits gets the answer the realm gives them while it is active. Only
      // the route knows where that point is, so a route that applies the seal
      // itself (see `RouteOptions.appliesArchivedSeal`) is handed it. Every other route
      // seals the caller here, as does a caller the ACL lets read the realm,
      // who can learn it is archived from any read.
      if (await host.isSealed(dispatch)) {
        let message = `Realm ${host.realmURL} is archived`;
        if (
          !dispatch.posture.appliesArchivedSeal ||
          context.coarseReadAllowed
        ) {
          return refusalOf(context, level, declined('archived', message));
        }
        host.record(context, { archivedSeal: new ArchivedRealmError(message) });
      }
    }
    if (
      !isLocal &&
      label.method === 'HEAD' &&
      dispatch.posture.coarseReadOnly
    ) {
      let answer = await host.headForNonReader(context);
      if (answer) {
        return answer;
      }
    }
    let unavailable = host.indexUnavailable(context);
    if (unavailable) {
      return unavailable;
    }
    // A `HEAD` the route answers with a read's headers passed the ACL
    // whoever sent it, so the read question is asked here, before the budget
    // of a caller its anonymous admission admits is checked.
    if (
      label.method === 'HEAD' &&
      dispatch.posture.headAsksRead &&
      !(isLocal && dispatch.posture.headAsksRead.skipsRealmInternal)
    ) {
      let answer = await host.headAsksRead(
        context,
        dispatch.posture.headAsksRead.anonymous,
      );
      if (answer) {
        return answer;
      }
    }
    let turnedAway = host.turnedAway(context);
    if (turnedAway) {
      return turnedAway;
    }
    // A run's write on a route that stages it in the run's overlay (ADR 027
    // §1.2). A run acts as a direct writer of its realm (ADR 026 §1.5), so a
    // run whose person the realm ACL declined is refused before it stages
    // anything, in the words its commit would refuse it in; a policy grant
    // never reaches a run's writes. A removal by a run that may only read the
    // realm has no overlay to be staged in.
    let staging = dispatch.posture.stagesRunWrites;
    if (staging && run) {
      if (run.readOnly) {
        if (staging === 'removal') {
          return refusalOf(
            context,
            level,
            declined(
              'run-read-only-removal',
              `an automation run may not remove ${host.localPath(target.url) || '/'}: it may only read this realm`,
            ),
          );
        }
      } else if (context.coarseAllowed === false) {
        return refusalOf(
          context,
          level,
          declined(
            'not-a-direct-writer',
            "The person this run acts as is not a direct writer of this workspace, so the run's write was not staged",
          ),
        );
      }
    }
    // A route only an automation run may call refuses anyone else once
    // every other step has admitted them, so a caller another step refuses
    // hears that step's refusal.
    let onlyRuns = dispatch.posture.admitsOnlyRuns;
    if (
      onlyRuns &&
      !(run && (onlyRuns.from === 'own-realm' ? run.ownRealm : !run.readOnly))
    ) {
      let { title, detail } = onlyRuns.refusal;
      return refusalOf(context, level, {
        ...declined('not-a-run', detail),
        ...(title ? { title } : {}),
      });
    }
    // A route that answers about writes under a call judged as a read has
    // the write lane settled last, for a caller every step has admitted. It
    // refuses nothing: what it declines is the answer.
    let writeLane = dispatch.posture.settlesWriteLane
      ? await host.settleWriteLane(context)
      : undefined;
    // So does the session a route reads who is looking from, which a public
    // read let through unchecked. It refuses nothing either.
    if (dispatch.posture.vouchesSession) {
      await host.vouchSession(context);
    }
    let clearance = clearanceFrom(host.draft(context), {
      requester,
      level,
      transport,
      rows: context.permissions,
      ...(capturedAs !== undefined ? { capturedAs } : {}),
      ...(writeLane ? { writeLane } : {}),
    });
    host.grant(context, clearance);
    return clearance;
  } finally {
    host.close(context);
  }
}
