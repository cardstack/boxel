// `checkCapabilities`: what the realm's gate would decide for a list of
// pairs, asked ahead of the calls, as a procedure (ADR 055 §1.1, §1.3). The
// work of the capability check route (`POST _capabilities`). The route serves
// it through `Realm.serve`, and `/mcp`'s in-process access runs it through
// `Realm.execute`, each under the clearance the realm's Clear granted the
// call, so both give one answer for one requester (ADR 057 §1.1).
//
// A decision and nothing else. Each pair is resolved the way an invocation
// resolves it and stops where the gate answers, so a check cannot stage, take
// a lock, enqueue an index job or broadcast an event: not because it is asked
// not to, but because it never reaches the part of the core that does any of
// those.
//
// Clear judges the check as a read, which is all the check itself does. Its
// pairs ask about writes too, so the work asks the clearance again at write
// (`Clearance.ask`) to learn what the realm ACL declined for writes: the two
// lanes together say which pairs the realm's policy judges. The answer is
// advisory: the gate decides again at invocation, so nothing may treat one of
// these as authorization (see `card-operations/capabilities.ts`).
//
// A malformed body and an over-cap list are a result, not a refusal: neither
// is one pair's problem and a truncated answer would read to the view driving
// off it as a list of denials, so the whole request is rejected, and each
// adapter words the rejection.

import {
  ANONYMOUS_CAPABILITY_CHECK,
  type AnonymousSource,
} from '../../anonymous-admission.ts';
import {
  checkCapabilities as checkPairs,
  listGrantedPaths,
  parseCapabilityChecks,
  parseGrantedPathsChecks,
  type CapabilityCaller,
} from '../../card-operations/capabilities.ts';
import type {
  CapabilityAnswer,
  GrantedPathsAnswer,
} from '../../card-operations/capability-wire.ts';
import {
  scopeCallerFor,
  type CoarseDeclined,
} from '../../card-operations/dispatch.ts';
import { searchPrincipal } from '../../card-operations/policy-query.ts';
import { emitCapabilityCheck } from '../../card-operations/telemetry.ts';
import {
  isOperationFailure,
  OperationFailure,
  type OperationError,
} from '../../card-operations/types.ts';
import type { Clearance, Judged } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal, RefusalReason } from '../refusal.ts';

// The check consumes the ACL's outcome, since the answer is interesting
// exactly for the caller the ACL declined. Its level is read: it writes
// nothing, and asking for write would refuse a caller who may read the realm
// the answer to "may I read this card?", and would make the check unaskable in
// a realm with no policy, where every answer is the ACL's own. It applies an
// archived realm's seal itself, once it knows whether the gate admits the
// caller to any pair, and a caller who isn't signed in is admitted where the
// policy opens any operation to one.
export const CHECK_CAPABILITIES: RealmDescriptor = {
  name: 'capabilities.check',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CAPABILITY_CHECK,
  },
};

export interface CheckCapabilitiesInput {
  // The request's body, `{ checks?, grantedPaths? }`, as JSON. `unreadable`
  // is a body that isn't JSON at all.
  body: { json: unknown } | 'unreadable';
  // What the realm records about a request from a caller who isn't signed in
  // (`anonymousSourceOf`): the HTTP route's. An `/mcp` call is always a
  // signed-in user's, and passes none.
  anonymousSource?: AnonymousSource;
}

// The answers to the pairs and to the path questions, in the order asked; or
// the request rejected whole, with the error its adapter words.
export type CapabilityCheckResult =
  | {
      kind: 'answered';
      checks: CapabilityAnswer[];
      grantedPaths?: GrantedPathsAnswer[];
    }
  | { kind: 'rejected'; error: OperationError };

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'capabilityCore'
  | 'policyJudgesDeclined'
  | 'chargeAnonymous'
  | 'anonymousWriteCaller'
>;

export const checkCapabilities: RealmProcedure<
  CheckCapabilitiesInput,
  CapabilityCheckResult,
  Reads
> = defineProcedure(CHECK_CAPABILITIES, check);

// The request rejected whole wherever the check fails as the operations
// layer words a failure, as it does for a body that isn't a list of
// questions.
async function check(
  input: CheckCapabilitiesInput,
  clearance: Clearance,
  host: Reads,
): Promise<CapabilityCheckResult | Refusal> {
  try {
    return await answer(input, clearance, host);
  } catch (e: unknown) {
    if (isOperationFailure(e)) {
      return { kind: 'rejected', error: e.error };
    }
    throw e;
  }
}

async function answer(
  { body, anonymousSource }: CheckCapabilitiesInput,
  clearance: Clearance,
  host: Reads,
): Promise<CapabilityCheckResult | Refusal> {
  let started = Date.now();
  if (body === 'unreadable') {
    throw new OperationFailure({
      status: 400,
      code: 'invalid-params',
      title: 'Invalid capability check',
      detail: `the request body is not valid JSON`,
    });
  }
  let checks = parseCapabilityChecks(body.json);
  let pathQuestions = parseGrantedPathsChecks(body.json, checks.length);
  // A caller admitted without a session is counted for every pair before any
  // is checked: each one loads its target and runs its grants as a read
  // would.
  let { anonymousCaller } = clearance;
  if (anonymousCaller && checks.length > 0) {
    let counted = await host.chargeAnonymous(
      sourceOf(anonymousSource),
      anonymousCaller,
      checks.length,
    );
    if (counted.kind !== 'counted') {
      return refusal(
        clearance,
        { effectiveUser: clearance.effectiveUser },
        'unauthenticated',
        counted.kind === 'rate-limited'
          ? {
              code: 'rate-limited',
              retryAfterSeconds: counted.retryAfterSeconds,
            }
          : { code: 'count-unavailable' },
        `the caller was admitted without a session, and its address is turned away: ${counted.kind}`,
      );
    }
  }
  let { judged, ...lanes } = await lanesOf(clearance, host, anonymousSource);
  // The caller is the one the write lane judged. On a realm anyone may read
  // but not write, Clear admits the check as a public read, which judges
  // nobody for a session asking to act as another user; the write lane's ask
  // is where that session is first judged. Read from its answer, the actor
  // the pairs are judged as, the search principal and the lanes all name
  // that one user.
  let actor = judged.effectiveUser ?? '';
  let who: CapabilityCaller = {
    caller: scopeCallerFor(actor),
    searchPrincipal: anonymousCaller
      ? { kind: 'anonymous', request: anonymousCaller.request }
      : searchPrincipal(judged.effectiveUser, judged.realmAuthority),
    ...(anonymousCaller ? { anonymousRequest: anonymousCaller.request } : {}),
    ...(anonymousCaller?.rateLimitKey
      ? { callApiAnonymous: { address: anonymousCaller.rateLimitKey } }
      : {}),
    ...lanes,
  };
  // A run's check judges each target as the run sees it, as its batch does.
  let core = host.capabilityCore(clearance.run);
  let { answers, admitsAny } = await checkPairs(core, checks, who);
  let pathAnswers =
    pathQuestions.length > 0
      ? await listGrantedPaths(core, pathQuestions, who)
      : undefined;
  // An archived realm answers a caller it reaches only through its policy
  // with its seal where the gate admits them to one of the pairs, and with
  // the answers themselves where it admits them to none, as it does while
  // active. A pair answered `true` on a predicate the check cannot run, a
  // create against a type, is not one it admits: the predicate may never hold
  // for this caller. Nor is a query answered `true`: a search meets the seal
  // only where it would return a row, and the check runs no search. A check
  // runs nothing, so what it decided about its pairs is all there is to
  // decide it by.
  let { seal } = clearance;
  if (seal && admitsAny) {
    return refusal(
      clearance,
      judged,
      'final',
      { code: 'archived' },
      seal.message,
    );
  }
  emitCapabilityCheck({
    kind: 'capability-check',
    realmURL: host.realmURL,
    actor: actor || null,
    coarseDeclined: lanes.coarseDeclined,
    pairs: answers.length,
    allowed: answers.filter((a) => a.allowed && !a.conditional).length,
    conditional: answers.filter((a) => a.conditional).length,
    denied: answers.filter((a) => !a.allowed).length,
    pathQuestions: pathQuestions.length,
    totalMs: Date.now() - started,
  });
  return {
    kind: 'answered',
    checks: answers,
    ...(pathAnswers ? { grantedPaths: pathAnswers } : {}),
  };
}

type Lanes = Omit<CapabilityCaller, 'caller' | 'searchPrincipal'> & {
  judged: Judged;
};

// What the realm ACL declined the caller, lane by lane, and who the write
// lane judged.
//
// One request asks about reads and writes together, and Clear judged it once,
// as a read. So the write lane is settled here, by asking the same permission
// check what it would say about a write of this realm. Without it a caller who
// may read but not write would be told the ACL allows them everything, and
// every write control in the view would render.
//
// A write the ACL refuses reaches the policy gate only where the realm would
// hand it there: the same question the real write is asked
// (`policyJudgesDeclined`). Anywhere else it is refused before it is routed,
// so its pair is refused outright rather than put to a policy that would never
// see the call.
async function lanesOf(
  clearance: Clearance,
  host: Reads,
  anonymousSource: AnonymousSource | undefined,
): Promise<Lanes> {
  if (clearance.coarse === 'unjudged') {
    // The realm never judged this call, which is the realm's own internal
    // dispatch. Nothing was declined.
    return {
      coarseDeclined: 'none',
      judged: {
        ...(clearance.effectiveUser
          ? { effectiveUser: clearance.effectiveUser }
          : {}),
      },
    };
  }
  let readAllowed = clearance.coarse === 'allowed';
  let write = await clearance.ask('write');
  let { judged } = write;
  if ('allowed' in write) {
    return { coarseDeclined: readAllowed ? 'none' : 'all', judged };
  }
  let coarseDeclined: CoarseDeclined = readAllowed ? 'writes' : 'all';
  // A caller who isn't signed in writes as the grant's acting user: a grant
  // that opts in to them makes their write as a user who may write the realm.
  // So the gate judges their writes against such grants whether the realm
  // admitted them to this check through its policy or its ACL let anyone read
  // it, as long as the policy opens a write to such callers and the realm
  // doesn't refuse their address.
  let policyJudgesWrite = await host.policyJudgesDeclined(
    write.coarse,
    judged.effectiveUser,
  );
  // A caller the realm let in through its ACL rather than its policy has had
  // no anonymous admission made for the request, so one is made for its
  // writes here. Its pairs are judged through the grants it settles, as the
  // writes themselves would be.
  let writeCaller =
    !policyJudgesWrite &&
    !clearance.anonymousCaller &&
    write.coarse?.declined === 'acl-unauthenticated' &&
    !judged.effectiveUser
      ? await host.anonymousWriteCaller(sourceOf(anonymousSource))
      : undefined;
  if (policyJudgesWrite || clearance.anonymousCaller || writeCaller) {
    // The realm asks whether a caller it declined a write could read the
    // realm only where its policy judges the write, so any other write is
    // declined outright even where the ACL lets them read.
    return {
      coarseDeclined,
      judged,
      ...(coarseDeclined === 'writes' && !policyJudgesWrite
        ? { writesDeclinedOutright: true as const }
        : {}),
      ...(writeCaller ? { anonymousRequest: writeCaller.request } : {}),
      ...(writeCaller?.rateLimitKey
        ? { callApiAnonymous: { address: writeCaller.rateLimitKey } }
        : {}),
    };
  }
  return {
    coarseDeclined,
    judged,
    writesRefused: judged.effectiveUser
      ? 'operation-not-permitted'
      : 'actor-required',
  };
}

// Only a call that authenticated nobody is counted or admitted anonymously,
// and only the HTTP route carries such a call.
function sourceOf(source: AnonymousSource | undefined): AnonymousSource {
  if (!source) {
    throw new Error(
      'a capability check from a caller who is not signed in came without its anonymous source',
    );
  }
  return source;
}

function refusal(
  clearance: Clearance,
  judged: Judged,
  kind: Refusal['kind'],
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind,
    reason,
    requester: clearance.requester,
    ...(judged.effectiveUser ? { effectiveUser: judged.effectiveUser } : {}),
    message,
  };
}
