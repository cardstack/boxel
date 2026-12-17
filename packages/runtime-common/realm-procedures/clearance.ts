import type { AnonymousCaller } from '../anonymous-admission.ts';
import type { CapabilityCaller } from '../card-operations/capabilities.ts';
import {
  scopeCallerFor,
  type CoarseDeclined,
  type ScopeInvocation,
} from '../card-operations/dispatch.ts';
import type { RealmPermissions } from '../index.ts';
import { ensureTrailingSlash } from '../paths.ts';
import type { AutomationRunCall, RequestContext } from '../realm.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { ArchivedRealmError } from '../router.ts';
import { disclosureOf } from './disclose.ts';
import {
  mint,
  type BaseClearance,
  type ClearOutcome,
  type Level,
  type Transport,
} from './contract.ts';
import {
  declinedOfThrown,
  isAclDeclined,
  kindOfDeclined,
  reasonOfDeclined,
  type AclDeclined,
  type Declined,
  type Refusal,
  type RefusalKind,
  type RefusalReason,
} from './refusal.ts';
import {
  withoutCredential,
  type Requester,
  type RunRequester,
  type UserRequester,
} from './requester.ts';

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
      refusal: AclDeclined;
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
  | { refused: RefusalKind; refusal: Refusal; coarse?: AclDeclined };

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
  // The call presented no credential at all (`RequestContext.anonymous`), so
  // it has no write of its own in flight for a read to wait on.
  anonymous?: true;
  gateInputs: GateInputs;
  // The call acts under a realm's own authority
  // (`RequesterLimits.realmAuthority`), as Clear recorded it.
  realmAuthority?: true;
  // The call's write lane, which Clear settles for a route that asks about
  // writes under a call judged as a read (`RouteOptions.settlesWriteLane`).
  writeLane?: WriteLane;
  // Asks whether the caller may act at `level`, after Clear admitted the call
  // at its own: a `HEAD` asking whether it may read, `_capabilities` asking
  // whether it may write. It asks, never enforces: a refusal is an answer
  // the route has a use for, not the call's outcome, so it is never logged
  // as a failed request, and the realm-wide `HEAD` exemption, which says
  // nothing about the caller, is not taken. An OAuth caller is refused
  // anything past its ceiling before the ACL is asked (ADR 056 §1.4).
  ask(level: Level): Promise<Answer>;
}

// What the realm ACL declines a call's caller, lane by lane, and how the
// realm's policy gate is to judge the writes it declines: by the policy, by
// grants a caller who isn't signed in was admitted to, or not at all
// (`writesDeclinedOutright`, `writesRefused`). See `CapabilityCaller`.
export type WriteLane = Pick<
  CapabilityCaller,
  | 'coarseDeclined'
  | 'writesRefused'
  | 'writesDeclinedOutright'
  | 'anonymousRequest'
  | 'callApiAnonymous'
>;

// What Clear learns about a call's caller as its steps run, as a value: who
// the caller is to this realm, the ACL's verdict, and what the procedure
// runs under. Each step records what it decides here, and Clear mints the
// call's clearance from it (`clearanceFrom`), never from the request context.
// `contextOf` writes the same facts onto the call's request context, which
// the realm's routes that take no clearance read.
export type ClearanceDraft = Partial<
  Pick<
    RequestContext,
    | 'authenticatedUser'
    | 'anonymous'
    | 'anonymousCaller'
    | 'principal'
    | 'diagnosticSession'
    | 'connectSession'
    | 'automationRun'
    | 'realmAuthority'
    | 'unvouchedSession'
    | 'delegatedSession'
    | 'oauthCaller'
    | 'coarseAllowed'
    | 'coarseRefusal'
    | 'coarseReadAllowed'
    | 'archivedSeal'
  >
>;

// Writes what Clear learned about a call's caller onto its request context,
// for the routes that read the context rather than a clearance, and decides
// the context's disclosure again from what it now records. The context is
// filled from the draft, never the reverse.
export function contextOf(facts: ClearanceDraft, context: RequestContext) {
  Object.assign(context, facts);
  context.disclosure = disclosureOf(context);
}

// What Clear produces for a call: the clearance it grants, or its refusal.
// Tell them apart with `isRefusal`.
export type Outcome = ClearOutcome<Clearance>;

// The refusal a check's decline is, for a call judged at `level`: the
// decline's kind and reason, with the requester and effective user the
// context records, so the value names the caller the decision was about
// (rule E). A decline made before the context learned whom it was refusing
// names them itself (`RefusedIdentity`).
export function refusalOf(
  context: RequestContext,
  level: Level,
  decline: Declined,
): Refusal {
  let { refused } = decline;
  let effectiveUser = refused
    ? refused.effectiveUser
    : context.authenticatedUser;
  return {
    refusal: true,
    kind: kindOfDeclined(decline, level),
    reason: reasonOfDeclined(decline),
    requester: refused ? refused.requester : requesterOf(context),
    ...(effectiveUser ? { effectiveUser } : {}),
    message: decline.message,
  };
}

// The refusal a refusal class thrown while judging a call at `level` is
// (`declinedOfThrown`). Undefined for an error that is no refusal, which the
// caller rethrows.
export function refusalOfThrown(
  context: RequestContext,
  level: Level,
  error: unknown,
): Refusal | undefined {
  let decline = declinedOfThrown(error);
  return decline ? refusalOf(context, level, decline) : undefined;
}

// The refusal a procedure returns for one the policy gate threw while it
// worked (ADR 055 §1.3), named for the caller the clearance names: the thrown
// class's kind and reason at the clearance's level. Undefined for an error
// that is no refusal, which the procedure rethrows.
export function refusalOfWork(
  clearance: Clearance,
  error: unknown,
): Refusal | undefined {
  let decline = declinedOfThrown(error);
  if (!decline) {
    return undefined;
  }
  return {
    refusal: true,
    kind: kindOfDeclined(decline, clearance.level),
    reason: reasonOfDeclined(decline),
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message: decline.message,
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
  let connect = context.connectSession;
  if (connect && context.authenticatedUser) {
    return {
      kind: 'user',
      bearer: context.authenticatedUser,
      via: 'connect',
      issuedAt: connect.iat,
      limits: {
        boundRealm: ensureTrailingSlash(connect.realm),
        ceiling: 'write',
      },
    };
  }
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
    context.coarseRefusal?.declined === 'acl-unauthenticated'
  ) {
    let address = context.anonymousCaller?.clientIP;
    return { kind: 'anonymous', ...(address ? { address } : {}) };
  }
  return { kind: 'unidentified' };
}

// A refusal a check decides about the caller the request context records,
// with the kind the decision had: the requester and the user the context
// says the call acted as, so an in-process reader learns as much of it as the
// realm knows (ADR 056 §1.2).
export function contextRefusal(
  context: RequestContext,
  kind: RefusalKind,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind,
    reason,
    requester: requesterOf(context),
    ...(context.authenticatedUser
      ? { effectiveUser: context.authenticatedUser }
      : {}),
    message,
  };
}

// The archived seal as the refusal it is: final, whoever the caller is, at
// any level. A route returns it where the realm would otherwise run what a
// caller its policy admitted asked for.
export function sealRefusal(
  context: RequestContext,
  seal: ArchivedRealmError,
): Refusal {
  return contextRefusal(context, 'final', { code: 'archived' }, seal.message);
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
    oauth: {
      clientId: caller.clientId,
      scopes: caller.scopes,
      resourceScopes: caller.resourceScopes,
    },
    limits: {
      ...(caller.permissionCeiling
        ? { ceiling: caller.permissionCeiling }
        : {}),
      ...(caller.tabPurpose ? { tabPurpose: caller.tabPurpose } : {}),
    },
  };
}

// The clearance Clear grants a call, minted from what its steps recorded
// (`ClearanceDraft`). The requester is the one Clear was given, with what
// Clear resolved about it: an automation run's card once its row is read, an
// OAuth caller's ceiling, a capture-URL token's user, the address of a caller
// the policy admitted without a session. `level` is the level Clear judged
// the call at: the one the route's descriptor declares (`_capabilities`, for
// one, is judged at `read` though it answers both lanes).
export function clearanceFrom(
  draft: ClearanceDraft,
  call: {
    requester: Requester;
    level: Level;
    transport: Transport;
    rows: RealmPermissions;
    ask: Clearance['ask'];
    // The user a capture-URL token Clear verified names.
    capturedAs?: string;
    writeLane?: WriteLane;
  },
): Clearance {
  let { level, transport, rows, ask } = call;
  let coarse = coarseVerdictOf(draft, level);
  let coarseDeclined: CoarseDeclined =
    typeof coarse === 'string' ? 'none' : coarse.declined;
  return mint<Clearance>({
    requester: clearedRequester(call.requester, draft, call.capturedAs),
    ...(draft.authenticatedUser
      ? { effectiveUser: draft.authenticatedUser }
      : {}),
    ...(draft.principal ? { principal: draft.principal } : {}),
    level,
    transport,
    coarse,
    rows,
    ...(draft.archivedSeal ? { seal: draft.archivedSeal } : {}),
    ...(draft.automationRun ? { run: draft.automationRun } : {}),
    ...(draft.anonymousCaller
      ? { anonymousCaller: draft.anonymousCaller }
      : {}),
    ...(draft.anonymous ? { anonymous: true as const } : {}),
    ...(draft.realmAuthority ? { realmAuthority: true as const } : {}),
    ...(call.writeLane ? { writeLane: call.writeLane } : {}),
    gateInputs: {
      caller: scopeCallerFor(draft.authenticatedUser ?? ''),
      coarseDeclined,
      ...(draft.anonymousCaller
        ? { anonymousRequest: draft.anonymousCaller.request }
        : {}),
    },
    ask,
  });
}

// The requester a clearance names: the one Clear was given, holding what
// Clear resolved about it and none of what Identify read from its credential
// for Clear to judge (`withoutCredential`).
function clearedRequester(
  given: Requester,
  draft: ClearanceDraft,
  capturedAs: string | undefined,
): Requester {
  // A capture-URL token is a credential Clear verifies itself, and the call
  // reads as the token's user whatever else it carried.
  if (capturedAs !== undefined) {
    return { kind: 'user', bearer: capturedAs, via: 'session', limits: {} };
  }
  if (draft.automationRun) {
    return runRequester(draft.automationRun);
  }
  let requester = withoutCredential(given);
  if (requester.kind === 'user') {
    let ceiling = draft.oauthCaller?.permissionCeiling;
    return ceiling && !requester.limits.ceiling
      ? { ...requester, limits: { ...requester.limits, ceiling } }
      : requester;
  }
  let address = draft.anonymousCaller?.clientIP;
  if (address && (requester.kind === 'anonymous' || !draft.authenticatedUser)) {
    return { kind: 'anonymous', address };
  }
  return requester;
}

function coarseVerdictOf(context: ClearanceDraft, level: Level): CoarseVerdict {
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
  if (!isAclDeclined(refusal)) {
    throw new Error(
      `a coarse refusal is one of the ACL's own decisions, not ${(refusal as Declined).declined}`,
    );
  }
  return {
    declined: context.coarseReadAllowed ? 'writes' : 'all',
    kind: kindOfDeclined(refusal, level),
    refusal,
  };
}
