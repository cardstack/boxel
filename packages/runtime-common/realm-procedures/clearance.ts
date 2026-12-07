import type { AnonymousCaller } from '../anonymous-admission.ts';
import {
  scopeCallerFor,
  type CoarseDeclined,
  type ScopeInvocation,
} from '../card-operations/dispatch.ts';
import type { RealmPermissions } from '../index.ts';
import type { AutomationRunCall, RequestContext } from '../realm.ts';
import type { ArchivedRealmError, CoarseRefusal } from '../router.ts';
import { refusalKindOf } from './refusal.ts';
import type { Requester } from './requester.ts';

// What a call asks for.
export type Level = 'read' | 'write' | 'administer';

// The realm ACL's answer for a call. `unjudged` is a call the ACL does not
// judge: a realm-internal dispatch, or a context the check has not run on.
// A declined call carries the ACL's own refusal and its kind, and whether
// the ACL declined everything or only the writes of a call that also reads.
export type CoarseVerdict =
  | 'allowed'
  | 'unjudged'
  | {
      declined: 'all' | 'writes';
      kind: 'unauthenticated' | 'insufficient';
      refusal: CoarseRefusal;
    };

// The part of a policy gate's invocation that clearance decides. A procedure
// adds what is its own: the route, a trace, whether the gate is advisory.
export type GateInputs = Pick<
  ScopeInvocation,
  'caller' | 'coarseDeclined' | 'seal' | 'anonymousRequest'
>;

// What clearance grants a call: who is calling, at what level, what the ACL
// decided, the realm's permission rows, and what the procedure needs to run
// under it: the deferred archived seal, the admitted run, the admitted
// anonymous caller, and the inputs the policy gate takes.
export interface Clearance {
  requester: Requester;
  // The user the call acts as. The requester's bearer, except under
  // assume-user, where it is the assumed user. Unset when the call
  // authenticated nobody.
  effectiveUser?: string;
  // The user the call's credential vouches for as themselves: verified end
  // to end, not revoked, not delegated, not assumed. Authority only where a
  // realm has to know the caller as someone another realm would accept.
  principal?: string;
  level: Level;
  coarse: CoarseVerdict;
  // The realm's permission rows the call was judged against.
  rows: RealmPermissions;
  // An archived realm's seal, held for a caller the ACL declined whom the
  // policy was handed, on a route that applies the seal itself.
  seal?: ArchivedRealmError;
  // The automation run the call was admitted as, in this realm.
  run?: AutomationRunCall;
  // The caller the realm's policy admitted though the call authenticated
  // nobody.
  anonymousCaller?: AnonymousCaller;
  gateInputs: GateInputs;
}

// The requester a request context describes. The context records identity
// as the permission check learned it, in several optional fields; this reads
// them in one fixed order, the most specific marker first.
//
// The context does not record everything a requester distinguishes. Under
// assume-user it holds only the assumed user, so the bearer reads as the
// effective user. A delegated session judged on the main path, and a signed
// capture URL, set only the user, so both read as a `session`. A requester
// built where the credential is verified records all three; this view does
// not try to.
export function requesterOf(context: RequestContext): Requester {
  if (context.realmInternal) {
    return { kind: 'realm-internal' };
  }
  let run = context.automationRun;
  if (run) {
    return {
      kind: 'run',
      bearer: run.actsAs,
      run: {
        id: run.runId,
        attempt: run.attempt,
        automationId: run.automationId,
      },
    };
  }
  let oauth = context.oauthCaller;
  if (oauth) {
    return {
      kind: 'user',
      bearer: oauth.user,
      via: oauth.tabPurpose ? 'tab' : 'oauth',
      oauth: { clientId: oauth.clientId, scopes: oauth.scopes },
      limits: {
        ...(oauth.permissionCeiling
          ? { ceiling: oauth.permissionCeiling }
          : {}),
        ...(oauth.tabPurpose ? { tabPurpose: oauth.tabPurpose } : {}),
      },
    };
  }
  let realmAuthority = context.realmAuthority
    ? { realmAuthority: true as const }
    : {};
  if (context.diagnosticSession && context.authenticatedUser) {
    return {
      kind: 'user',
      bearer: context.authenticatedUser,
      via: 'diagnostic',
      limits: realmAuthority,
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
        ...(unvouched.delegated ? { boundRealm: unvouched.realm } : {}),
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
  if (context.anonymous) {
    let address = context.anonymousCaller?.clientIP;
    return { kind: 'anonymous', ...(address ? { address } : {}) };
  }
  return { kind: 'unidentified' };
}

// The clearance a request context describes, for a call at `level`: a typed
// view over what the realm's request pipeline recorded. It reads the
// context and changes nothing.
export function clearanceOf(context: RequestContext, level: Level): Clearance {
  let coarse = coarseVerdictOf(context);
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
      ...(context.archivedSeal ? { seal: context.archivedSeal } : {}),
      ...(context.anonymousCaller
        ? { anonymousRequest: context.anonymousCaller.request }
        : {}),
    },
  };
}

function coarseVerdictOf(context: RequestContext): CoarseVerdict {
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
  let kind = refusalKindOf(refusal);
  if (kind !== 'unauthenticated' && kind !== 'insufficient') {
    throw new Error(
      `a coarse refusal is one of the ACL's own decisions, not ${kind ?? 'an unknown error'}`,
    );
  }
  return {
    declined: context.coarseReadAllowed ? 'writes' : 'all',
    kind,
    refusal,
  };
}
