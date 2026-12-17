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
// pairs ask about writes too, so Clear settles the call's write lane as well
// (`RouteOptions.settlesWriteLane`): what the realm ACL declined for writes,
// and how the policy gate judges those writes. The two lanes together say
// which pairs the realm's policy judges. The answer is advisory: the gate decides again at invocation, so nothing may treat one of
// these as authorization (see `card-operations/capabilities.ts`).
//
// A malformed body and an over-cap list are refused whole
// (`invalid-capability-check`), not answered pair by pair: neither is one
// pair's problem, and a truncated answer would read to the view driving off
// it as a list of denials.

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
import { scopeCallerFor } from '../../card-operations/dispatch.ts';
import { searchPrincipal } from '../../card-operations/policy-query.ts';
import { emitCapabilityCheck } from '../../card-operations/telemetry.ts';
import {
  isOperationFailure,
  OperationFailure,
} from '../../card-operations/types.ts';
import type { Clearance, WriteLane } from '../clearance.ts';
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
// caller to any pair, a caller who isn't signed in is admitted where the
// policy opens any operation to one, and Clear settles its write lane.
export const CHECK_CAPABILITIES: RealmDescriptor = {
  name: 'capabilities.check',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CAPABILITY_CHECK,
    settlesWriteLane: true,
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

// The answers to the pairs and to the path questions, in the order asked.
export interface CapabilityCheckResult {
  checks: CapabilityAnswer[];
  grantedPaths?: GrantedPathsAnswer[];
}

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  'realmURL' | 'capabilityCore' | 'chargeAnonymous'
>;

export const checkCapabilities: RealmProcedure<
  CheckCapabilitiesInput,
  CapabilityCheckResult,
  Reads
> = defineProcedure(CHECK_CAPABILITIES, check);

// The request refused whole wherever the check fails as the operations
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
      return refusal(
        clearance,
        'final',
        { code: 'invalid-capability-check', error: e.error },
        e.error.detail,
      );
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
  let lanes = writeLaneOf(clearance);
  let actor = clearance.effectiveUser ?? '';
  let who: CapabilityCaller = {
    caller: scopeCallerFor(actor),
    searchPrincipal: anonymousCaller
      ? { kind: 'anonymous', request: anonymousCaller.request }
      : searchPrincipal(clearance.effectiveUser, clearance.realmAuthority),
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
    return refusal(clearance, 'final', { code: 'archived' }, seal.message);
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
    checks: answers,
    ...(pathAnswers ? { grantedPaths: pathAnswers } : {}),
  };
}

// The write lane Clear settled for the check (`RouteOptions.settlesWriteLane`),
// which its posture asks for.
function writeLaneOf(clearance: Clearance): WriteLane {
  if (!clearance.writeLane) {
    throw new Error(
      'a capability check was cleared without its write lane settled',
    );
  }
  return clearance.writeLane;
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
  kind: Refusal['kind'],
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind,
    reason,
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message,
  };
}
