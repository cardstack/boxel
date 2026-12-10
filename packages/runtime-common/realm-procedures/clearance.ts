import type { AnonymousCaller } from '../anonymous-admission.ts';
import {
  scopeCallerFor,
  type CoarseDeclined,
  type ScopeInvocation,
} from '../card-operations/dispatch.ts';
import type { RealmPermissions } from '../index.ts';
import { ensureTrailingSlash } from '../paths.ts';
import type { AutomationRunCall, RequestContext } from '../realm.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import {
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  isCoarseRefusal,
  type ArchivedRealmError,
  type CoarseRefusal,
} from '../router.ts';
import type { BaseClearance, ClearOutcome, Level } from './contract.ts';
import {
  coarseRefusalKindOf,
  reasonOfThrown,
  refusalKindOf,
  type Refusal,
  type RefusalKind,
} from './refusal.ts';
import type { Requester, RunRequester, UserRequester } from './requester.ts';

// What a call asks for: the permission the realm's permission check tests.
// Declared with the contract both servers share.
export type { Level };

// The realm ACL's answer for a call. `unjudged` is a call the ACL does not
// judge: a realm-internal dispatch, or a context the check has not run on.
// A declined call carries the ACL's own refusal and its kind, and whether
// the ACL declined everything or only the writes of a call that also reads.
// The kind is `final` for a declined administer call, whoever asked.
export type CoarseVerdict =
  | 'allowed'
  | 'unjudged'
  | {
      declined: 'all' | 'writes';
      kind: RefusalKind;
      refusal: CoarseRefusal;
    };

// The part of a policy gate's invocation that clearance decides. A procedure
// adds what is its own: the route, a trace, whether the gate is advisory,
// and the seal, which only the card read hands to the gate (from
// `Clearance.seal`); every other route applies the seal itself, at its own
// point.
export type GateInputs = Pick<
  ScopeInvocation,
  'caller' | 'coarseDeclined' | 'anonymousRequest'
>;

// The answer to asking a cleared call's permission again at another level
// (`Clearance.ask`): allowed, or refused with the refusal's kind (the same
// as the refusal's own, kept beside it so a caller branches on the answer
// without opening the value) and the refusal as a value. `coarse` is the
// ACL's own refusal where the ACL is what said no and a grant could still
// change it, which is what the realm's policy and its anonymous admission
// judge. A final refusal (an OAuth ceiling, a credential the realm cannot
// accept, administration) has none.
export type Answer =
  | 'allowed'
  | { refused: RefusalKind; refusal: Refusal; coarse?: CoarseRefusal };

// What clearance grants a call: who is calling, at what level, what the ACL
// decided, the realm's permission rows, and what the procedure needs to run
// under it: the deferred archived seal, the admitted run, the admitted
// anonymous caller, and the inputs the policy gate takes.
// The requester, the user the call acts as and the level are the base's
// (`BaseClearance`). On a realm the user the call acts as is the requester's
// bearer, except under assume-user, where it is the assumed user.
export interface Clearance extends BaseClearance {
  // The user the call's credential vouches for as themselves: verified end
  // to end, not revoked, not delegated, not assumed. Authority only where a
  // realm has to know the caller as someone another realm would accept.
  principal?: string;
  coarse: CoarseVerdict;
  // The realm's permission rows the call was judged against.
  rows: RealmPermissions;
  // An archived realm's seal, held for a caller the ACL declined whom the
  // policy was handed. The procedure applies it at its own point, or hands
  // it to the gate where the card read does.
  seal?: ArchivedRealmError;
  // The automation run the call was admitted as, in this realm.
  run?: AutomationRunCall;
  // The caller the realm's policy admitted though the call authenticated
  // nobody.
  anonymousCaller?: AnonymousCaller;
  gateInputs: GateInputs;
  // Set on a call that came in through the connector's `/mcp` resource
  // rather than over HTTP, which the policy's decisions are recorded under
  // (`policyRouteFor`).
  via?: 'mcp';
  // Asks whether the caller may act at `level`, after Clear admitted the call
  // at its own: a `HEAD` asking whether it may read, `_capabilities` asking
  // whether it may write. It asks, never enforces: a refusal is an answer
  // the route has a use for, not the call's outcome, so it is never logged
  // as a failed request, and the realm-wide `HEAD` exemption, which says
  // nothing about the caller, is not taken. An OAuth caller is refused
  // anything past its ceiling before the ACL is asked (ADR 056 §1.4).
  ask(level: Level): Promise<Answer>;
}

// A clearance's facts without the realm that can be asked again: what a
// request context records, read by `clearanceOf`.
export type ClearanceView = Omit<Clearance, 'ask'>;

// What Clear produces for a call: the clearance it grants, or its refusal.
// Tell them apart with `isRefusal`.
export type Outcome = ClearOutcome<Clearance>;

// The refusal a request context describes, for a refusal the realm's
// pipeline threw as a class while judging a call at `level`: the thrown
// class's kind and reason, with the requester and effective user the context
// recorded, so the value names the caller the decision was about (rule E).
// Undefined for an error that is no refusal, which the caller rethrows.
export function refusalOf(
  context: RequestContext,
  level: Level,
  error: unknown,
): Refusal | undefined {
  let kind = refusalKindOf(error, level);
  let reason = reasonOfThrown(error);
  if (kind === undefined || reason === undefined) {
    return undefined;
  }
  // A refusal thrown before the context learned whom it was refusing says so
  // itself (`RefusedIdentity`); otherwise the context does.
  let refused =
    error instanceof AuthenticationError || error instanceof AuthorizationError
      ? error.refused
      : undefined;
  let effectiveUser = refused
    ? refused.effectiveUser
    : context.authenticatedUser;
  return {
    refusal: true,
    kind,
    reason,
    requester: refused ? refused.requester : requesterOf(context),
    ...(effectiveUser ? { effectiveUser } : {}),
    message: (error as Error).message,
  };
}

// The requester a run-token call is, from what the realm knows of the run:
// the token's fields, and the automation card once the run's row is read.
export function runRequester(run: {
  runId: string;
  attempt: number;
  actsAs: string;
  automationId?: RealmResourceIdentifier;
}): RunRequester {
  return {
    kind: 'run',
    bearer: run.actsAs,
    run: {
      id: run.runId,
      attempt: run.attempt,
      ...(run.automationId ? { automationId: run.automationId } : {}),
    },
  };
}

// The requester a request context describes. The context records identity
// as the permission check learned it, in several optional fields; this reads
// them in one fixed order, the most specific marker first.
//
// The context does not record everything a requester distinguishes. Under
// assume-user it holds only the assumed user, so the bearer reads as the
// effective user. A delegated session judged on the main path, a render
// session (read-only, as the user it names) and a signed capture URL set
// only the user, so all three read as a `session`. A requester built where
// the credential is verified records each of them; this view does not try
// to.
export function requesterOf(context: RequestContext): Requester {
  if (context.realmInternal) {
    return { kind: 'realm-internal' };
  }
  let run = context.automationRun;
  if (run) {
    return runRequester(run);
  }
  let oauth = context.oauthCaller;
  if (oauth) {
    return oauthRequester(oauth);
  }
  let realmAuthority = context.realmAuthority
    ? { realmAuthority: true as const }
    : {};
  let diagnostic = context.diagnosticSession;
  if (diagnostic && context.authenticatedUser) {
    return {
      kind: 'user',
      bearer: context.authenticatedUser,
      via: 'diagnostic',
      limits: {
        ...realmAuthority,
        ...(diagnostic.scope === 'realm'
          ? { boundRealm: ensureTrailingSlash(diagnostic.realm) }
          : {}),
      },
    };
  }
  let unvouched = context.unvouchedSession;
  if (unvouched) {
    return {
      kind: 'user',
      bearer: unvouched.user,
      via: unvouched.delegated ? 'delegated' : 'session',
      issuedAt: unvouched.iat,
      limits: {
        ...realmAuthority,
        ...(unvouched.delegated
          ? { boundRealm: ensureTrailingSlash(unvouched.realm) }
          : {}),
      },
    };
  }
  if (context.authenticatedUser) {
    return {
      kind: 'user',
      bearer: context.principal ?? context.authenticatedUser,
      via: 'session',
      limits: realmAuthority,
    };
  }
  // The public path marks a call with no credential `anonymous`. A realm
  // that is not public records such a call only as the ACL's unauthenticated
  // refusal, which the missing credential alone raises, and, where its
  // policy admitted the call, as the admitted caller.
  if (
    context.anonymous ||
    context.anonymousCaller ||
    context.coarseRefusal instanceof CoarseAuthenticationRequired
  ) {
    let address = context.anonymousCaller?.clientIP;
    return { kind: 'anonymous', ...(address ? { address } : {}) };
  }
  return { kind: 'unidentified' };
}

// A refusal the realm words as a finished response rather than as a reason
// of its own (the policy-worded not-found and sign-in answers, a
// non-reader's `HEAD`, the anonymous budget, the index being unavailable),
// carried through the `http` escape hatch (ADR 055 §1.3, ADR 056 §1.2)
// with the kind the decision had and the caller it was about, so an
// in-process reader learns as much of it as the realm knows, and the mapper
// answers the response unchanged.
export function wordedRefusal(
  context: RequestContext,
  kind: RefusalKind,
  response: Response,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind,
    reason: { code: 'http', response },
    requester: requesterOf(context),
    ...(context.authenticatedUser
      ? { effectiveUser: context.authenticatedUser }
      : {}),
    message,
  };
}

// The requester an OAuth caller is, whether the realm admitted the caller
// (and recorded it on the request context) or refused it after the lookup:
// the user via its token or a tab's, with the client, and the limits the
// token itself sets.
export function oauthRequester(
  caller: NonNullable<RequestContext['oauthCaller']>,
): UserRequester {
  return {
    kind: 'user',
    bearer: caller.user,
    via: caller.tabPurpose ? 'tab' : 'oauth',
    oauth: { clientId: caller.clientId, scopes: caller.scopes },
    limits: {
      ...(caller.permissionCeiling
        ? { ceiling: caller.permissionCeiling }
        : {}),
      ...(caller.tabPurpose ? { tabPurpose: caller.tabPurpose } : {}),
    },
  };
}

// The clearance a request context describes, for a call at `level`: a typed
// view over what the realm's request pipeline recorded. It reads the
// context and changes nothing. The context does not record the level the
// pipeline judged the call at, so `level` must be that level: the one the
// route's registration derived (`_capabilities`, for one, is judged at
// `read` though it answers both lanes). A view asked at another level
// reports the ACL's verdict against the wrong question.
export function clearanceOf(
  context: RequestContext,
  level: Level,
): ClearanceView {
  let coarse = coarseVerdictOf(context, level);
  let coarseDeclined: CoarseDeclined =
    typeof coarse === 'string' ? 'none' : coarse.declined;
  return {
    requester: requesterOf(context),
    ...(context.authenticatedUser
      ? { effectiveUser: context.authenticatedUser }
      : {}),
    ...(context.principal ? { principal: context.principal } : {}),
    level,
    coarse,
    rows: context.permissions,
    ...(context.archivedSeal ? { seal: context.archivedSeal } : {}),
    ...(context.automationRun ? { run: context.automationRun } : {}),
    ...(context.anonymousCaller
      ? { anonymousCaller: context.anonymousCaller }
      : {}),
    gateInputs: {
      caller: scopeCallerFor(context.authenticatedUser ?? ''),
      coarseDeclined,
      ...(context.anonymousCaller
        ? { anonymousRequest: context.anonymousCaller.request }
        : {}),
    },
  };
}

function coarseVerdictOf(context: RequestContext, level: Level): CoarseVerdict {
  if (context.coarseAllowed === undefined) {
    return 'unjudged';
  }
  if (context.coarseAllowed) {
    return 'allowed';
  }
  let refusal = context.coarseRefusal;
  if (!refusal) {
    throw new Error(
      'a request context the ACL declined carries no coarse refusal',
    );
  }
  if (!isCoarseRefusal(refusal)) {
    throw new Error(
      `a coarse refusal is one of the ACL's own decisions, not ${(refusal as object).constructor?.name ?? typeof refusal}`,
    );
  }
  return {
    declined: context.coarseReadAllowed ? 'writes' : 'all',
    kind: coarseRefusalKindOf(refusal, level),
    refusal,
  };
}
