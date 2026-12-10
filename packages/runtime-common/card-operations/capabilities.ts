import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { rri } from '../realm-identifiers.ts';
import type { AnonymousRequest } from './anonymous-request.ts';
import type { AnonymousCallApiCaller } from './call-api.ts';
import {
  CAPABILITY_CHECK_CAP,
  type CapabilityAnswer,
  type CapabilityCheck,
  type GrantedPathsAnswer,
  type GrantedPathsCheck,
  type KeyReadiness,
} from './capability-wire.ts';
import { settledWithin, STAGING_WIDTH } from './coordinator.ts';
import {
  canonicalizeTarget,
  loadPolicyToGate,
  newOperationScope,
  resolveGatedOperation,
  rootLanding,
  resolveOperation,
  resolvedTypeOf,
  resolvesToWrite,
  updatesStoredFile,
  updateTurnsOnStoredFile,
  type CoarseDeclined,
  type GatedOperation,
  type OperationCore,
  type OperationScope,
  type ScopeCaller,
} from './dispatch.ts';
import { needsActor } from './envelope.ts';
import { GateTrace } from './gate-trace.ts';
import {
  isRealmPathRef,
  storedWriteRefusal,
  type LoadedPolicy,
} from './gate.ts';
import { ANONYMOUS_ACTOR } from './anonymous-actor.ts';
import { grantedPaths } from './granted-paths.ts';
import { principalQueryScope, type SearchPrincipal } from './policy-query.ts';
import {
  OperationFailure,
  isOperationFailure,
  isRealmPathOperation,
  travelsAsWrite,
  type BaseOperation,
  type OperationErrorCode,
  type OperationDefinition,
  type OperationTarget,
} from './types.ts';

// ============================================================================
// The capability check: what the gate would decide, asked ahead of the call.
//
// A permission framework that cannot drive a UI gets worked around, and the
// workaround is to render every control and let the refusal arrive after the
// click. So a caller may ask, for a bounded list of `{ target, operation }`
// pairs, whether the gate would admit each — and hide the controls it would
// not.
//
// Three things keep the answer honest.
//
// It is the gate's own decision, not a second reading of the policy. A check
// resolves the operation exactly as an invocation does and stops where the
// gate answers, so there is no parallel implementation to drift. What it
// cannot do is anything past that point: it never reaches the coordinator, so
// it stages nothing, takes no lock, enqueues no index job and broadcasts no
// event. That is a property of which function it calls rather than of a flag
// it sets, because a flag meaning "do not actually do it" is one refactor
// away from being dropped on a mutation.
//
// It is advisory, and nothing may treat it as authorization. The gate decides
// again at invocation, against the state as it is then — so a `true` here is
// what the answer was a moment ago, not a promise about the call. The data a
// predicate reads can change in between, which is the window every consumer of
// a permission lives with. Skipping the server check on the strength of one of
// these answers is always available and always wrong.
//
// It tells a caller nothing the realm would not otherwise tell them. A caller
// the realm ACL would not let read the realm gets a bare boolean: no reason,
// no rule, and the same answer for a card no grant admits as for a card that
// is not there — the rule the refusal table already holds, so a check cannot
// be turned into an oracle for which cards exist. A caller who may read the
// realm can list it anyway, so they are told why.
//
// A query is the one operation the gate does not decide. It is not invoked on
// a card: a search names it with the type that declares it, and the search
// authorizes it by composing into the query it runs the filter of each grant
// the caller holds on it (`policyQueryScope`). The gate refuses every query
// for that reason, and a check that stopped at the gate would call a query
// refused that the search serves. So a query pair is answered by the search's
// own judgment, the same call the search makes (`principalQueryScope`), and
// the check still has no reading of the policy of its own.
//
// That judgment is a weaker one than the gate's. A query grant does not admit
// or refuse a target, and it names no caller: its predicate narrows the rows
// the search returns by who is asking. So `true` for a query says the policy
// holds a grant on it for this type that compiled a search filter, and it is
// the same answer for every signed-in caller the ACL declines. It does not say
// any row will match for this one: a caller the filter matches nothing for is
// told `true` too, and their search returns no rows. Only a caller the ACL
// would not let read the realm is judged this way, since one who may read it
// runs the query unscoped. They are told a bare `true`, which reveals what a
// create's bare `true` does: that the policy grants this operation on this
// type. It says nothing about which cards exist.
//
// A query pair's target is that type. A card target names no search a query
// could run in, and is refused the way invoking the query on the card is.
//
// A pair may also ask for the operation's readiness: whether a `callApi`
// invoked from a card would have every credential it sends, and what would fix
// it if not. It is asked only of a pair the gate admits, since a caller who may
// not invoke the operation has nothing to be ready for, and answered by the
// realm server's sender from its bindings and grants without opening any key.
// It is advisory in the same way: the call checks its bindings again.
// ============================================================================

// What the realm supplies about the caller for a whole request: who they are,
// and what the realm ACL declined them. One value covers every pair, because
// `CoarseDeclined` already distinguishes the read lane from the write lane —
// which is exactly what a request carrying both kinds of question needs.
export interface CapabilityCaller {
  caller: ScopeCaller;
  // The request-wide admission a caller without a session passed. Capability
  // pairs must be judged through the same eligible grants as an invocation.
  anonymousRequest?: AnonymousRequest;
  // Where such a caller was admitted from, which a `callApi`'s readiness is
  // read for: a share counts them by address.
  callApiAnonymous?: AnonymousCallApiCaller;
  // Who a search this caller sent would run for. A query pair is judged as
  // that search is, so it is judged for the same principal: a request a
  // render sends runs under a realm's own authority, which no policy grants
  // anything.
  searchPrincipal: SearchPrincipal | undefined;
  coarseDeclined: CoarseDeclined;
  // Set where the realm ACL refuses this caller's writes in a way no policy
  // may judge: nobody signed in, a session that may only read, a realm that
  // names no policy. Such a write is refused before it is routed, so it never
  // reaches the gate, and neither does its pair here. The code is the one its
  // refusal comes closest to: `actor-required` for the 401 a caller who
  // authenticated nobody is given, `operation-not-permitted` for the 403.
  writesRefused?: 'actor-required' | 'operation-not-permitted';
  // Set where the ACL lets this caller read the realm and the realm declines
  // their writes outright all the same: a write its policy doesn't judge,
  // such as one from a caller who isn't signed in, for which the realm never
  // asks whether they could read. Each such write is judged as the realm
  // judges it, as a caller declined everything, while their reads keep the
  // ACL's answer.
  writesDeclinedOutright?: true;
}

// Answer every pair, in order.
//
// The pairs are decided on one scope, so the invocations of one request cost
// one read of each index row between them, and a pair sent twice is decided
// once. Bounded at the width staging is bounded at, and for the same reason:
// deciding a pair reads the target's index row, and how many pairs arrive is
// the caller's number — so resolving them all at once would put the whole
// request's reads on the pool together.
//
// No pair's answer is another's problem. A pair the realm cannot decide
// answers as itself, denied, and the request still answers every other one.
export async function checkCapabilities(
  core: OperationCore,
  checks: readonly CapabilityCheck[],
  who: CapabilityCaller,
): Promise<CapabilityOutcome> {
  let scope = newOperationScope(core, {
    caller: who.caller,
    anonymousRequest: who.anonymousRequest,
    advisory: true,
    // A caller who may read the realm and whose writes are refused outright
    // has nothing for the policy to decide: their reads are the ACL's, and
    // their writes are refused below whatever a grant says. So the gate is not
    // asked about either, and no policy is loaded for them.
    coarseDeclined:
      who.writesRefused && who.coarseDeclined === 'writes'
        ? 'none'
        : who.coarseDeclined,
  });
  let distinct = new Map<string, CapabilityCheck>();
  let keys = checks.map((check) => {
    let key = `${check.operation}\u0000${targetKey(check.target)}\u0000${check.readiness ? 'readiness' : ''}\u0000${check.directory ?? ''}\u0000${check.creationPath ?? ''}`;
    if (!distinct.has(key)) {
      distinct.set(key, check);
    }
    return key;
  });
  let asked = [...distinct];
  let outcomes = await settledWithin(STAGING_WIDTH, asked, ([, check]) =>
    decide(core, check, who, scope),
  );
  let decided = new Map<string, PairDecision>();
  asked.forEach(([key], index) => {
    let outcome = outcomes[index];
    decided.set(
      key,
      outcome.status === 'fulfilled'
        ? outcome.value
        : // `decide` answers its own faults, so a rejection here is the check
          // itself failing rather than the gate refusing. Denied, like every
          // other way a decision cannot be reached.
          { answer: { allowed: false }, admitted: false },
    );
  });
  return {
    // The echo comes from the question this position asked, so two spellings
    // of one target each answer in their own terms.
    answers: checks.map((check, index) => ({
      ...decided.get(keys[index])!.answer,
      operation: check.operation,
      target: check.target,
      ...aimOf(check),
    })),
    admitted: checks.map((_check, index) => decided.get(keys[index])!.admitted),
    admitsAny: [...decided.values()].some(({ admitted }) => admitted),
  };
}

// What a check answers, and whether the gate admitted each of its pairs
// outright, in the order asked. A pair answered `true` on a predicate the
// check could not run is not one it admitted: whether that grant would admit
// the caller is not known until the call. A server-side consumer that acts on
// a check reads `admitted`, never `answers`.
export interface CapabilityOutcome {
  answers: CapabilityAnswer[];
  admitted: boolean[];
  admitsAny: boolean;
}

// One answer without the question echoed back onto it, which is what the
// positions do.
type CapabilityDecision = Omit<CapabilityAnswer, 'operation' | 'target'>;

// One pair's answer, and whether the gate admitted the pair outright rather
// than leaving it to a predicate the check cannot run.
interface PairDecision {
  answer: CapabilityDecision;
  admitted: boolean;
}

async function decide(
  core: OperationCore,
  check: CapabilityCheck,
  who: CapabilityCaller,
  scope: OperationScope,
): Promise<PairDecision> {
  // A non-reader is told one thing however the answer was reached, so the
  // reason is dropped rather than computed and discarded — and `conditional`
  // with it, since that would say a grant names the target's type.
  let bare = who.coarseDeclined === 'all';
  let refused = (reason: OperationErrorCode): PairDecision => ({
    answer: bare ? { allowed: false } : { allowed: false, reason },
    admitted: false,
  });
  // An admitted pair that asked for readiness carries it, read once the
  // operation it is about has resolved.
  let admittedWith = async (
    definition: OperationDefinition,
    target: OperationTarget,
    pairScope: OperationScope,
    answer: CapabilityDecision,
    outright: boolean,
  ): Promise<PairDecision> => {
    // A readiness the realm can't read leaves the pair without one, never
    // refused: whether the caller may invoke the operation is already decided.
    let readiness = check.readiness
      ? await readinessOf(
          core,
          check,
          definition,
          target,
          who,
          pairScope,
        ).catch(() => undefined)
      : undefined;
    return {
      answer: readiness ? { ...answer, readiness } : answer,
      admitted: outright,
    };
  };
  try {
    let target = targetFor(core, check.target, check.operation);
    // A write the realm declines outright is judged and told as a
    // non-reader's, whatever the ACL says of this caller's reads. An
    // operation that does not resolve travels as a read would, and is told
    // as the ACL answers this caller's reads.
    let pairScope = scope;
    if (
      who.writesDeclinedOutright &&
      (await resolvesToWrite(core, target, check.operation, scope))
    ) {
      bare = true;
      pairScope = scope.derive({ coarseDeclined: 'all' });
    }
    // A caller the realm places cards for, which includes one whose writes it
    // declines outright, never chooses where one lands (ADR 038 §1.4): the
    // create route refuses one aimed beneath the realm's root. So a pair
    // aimed at a directory asks about a create they can't make, and judging
    // it there would tell them which directories a grant covers.
    if (bare && (check.directory ?? '') !== '') {
      return refused('operation-not-permitted');
    }
    // A caller the ACL lets read the realm runs a query unscoped, and the gate
    // answers them from the ACL. Anyone else's query the gate refuses, and
    // records why in the trace a scope carries, so the pair is asked of the
    // search instead. That is the gate's own word for why it refused, read
    // off the resolution the pair makes anyway.
    let trace = bare ? new GateTrace() : undefined;
    let gateScope = trace ? pairScope.derive({ trace }) : pairScope;
    // An `update` of a file is judged as the file stored at its URL, as the
    // verbatim write routes that carry it out judge it, whatever its extension
    // names (see `updatesStoredFile`). For a caller the realm ACL declined
    // outright, the policy the gate decides on is loaded first, so an update
    // no grant covers at the path reads nothing stored there.
    let loaded: LoadedPolicy | undefined;
    let asFile = false;
    if (check.operation === 'update' && updateTurnsOnStoredFile(core, target)) {
      if (gateScope.coarseDeclined === 'all') {
        loaded = await loadPolicyToGate(core, gateScope, check.operation);
      }
      asFile = await updatesStoredFile(core, target, gateScope, loaded);
    }
    let gated: GatedOperation;
    try {
      gated = await resolveGatedOperation(
        core,
        target,
        check.operation,
        gateScope,
        {
          // Where the create the pair asks about would land: where it is
          // aimed, judged as the create itself would be, with the realm
          // choosing the card's id for a caller it places cards for.
          landing: rootLanding(core, target, {
            ...aimOf(check),
            ...(bare ? { mintIds: true } : {}),
          }),
          ...(asFile ? { asFile: true as const } : {}),
          ...(loaded ? { loaded } : {}),
        },
      );
    } catch (e: unknown) {
      if (trace?.refusal !== 'query-lane') {
        throw e;
      }
      return target.kind === 'type'
        ? await searchDecision(core, target.codeRef, check.operation, who)
        : refused('wrong-entry-point');
    }
    let { definition, decision } = gated;
    if (definition.base === 'query' && target.kind === 'instance') {
      return refused('wrong-entry-point');
    }
    if (who.writesRefused && travelsAsWrite(definition.base)) {
      // A caller refused for want of signing in is told what signing in
      // would leave them needing, since that is the next thing the card
      // shows. Only a caller who may read the realm: anyone else learns
      // nothing about its operations.
      let readiness =
        check.readiness &&
        who.coarseDeclined !== 'all' &&
        who.writesRefused === 'actor-required'
          ? await readinessOf(
              core,
              check,
              definition,
              target,
              who,
              pairScope,
            ).catch(() => undefined)
          : undefined;
      let refusal = refused(who.writesRefused);
      return readiness
        ? { ...refusal, answer: { ...refusal.answer, readiness } }
        : refusal;
    }
    // An operation that reads `actor()` has no actor to read for a caller
    // who isn't signed in, and the realm refuses its invocation with a 401
    // once the gate has let it through, before any write lock decides it.
    if (who.caller.kind !== 'user' && needsActor(definition)) {
      return refused('actor-required');
    }
    if (decision.kind !== 'pending') {
      return await admittedWith(
        definition,
        target,
        pairScope,
        { allowed: true },
        true,
      );
    }
    // A write the gate matched a grant for and left to its predicate. The
    // write lock decides it against the card as the lock holds it, and a
    // check holds no lock, so it asks the same question of the card as it is
    // stored now: the answer the lock would give if nothing changes before the
    // call takes it. A refusal is reported in the lock's own words, so a
    // reader is told a predicate that threw as the fault the invocation
    // answers, not as a refusal.
    if (target.kind === 'instance') {
      let refusal = await storedWriteRefusal(core, {
        target,
        name: check.operation,
        decision,
        scope: pairScope,
      });
      return refusal
        ? refused(refusal.error.code)
        : await admittedWith(
            definition,
            target,
            pairScope,
            { allowed: true },
            true,
          );
    }
    // A create against a type is judged by the card it would mint, which does
    // not exist while the control that would mint it is being rendered. So
    // the most the check can say is that a grant matched and its predicate is
    // still to run. A non-reader is told that as `true`: the control is worth
    // showing, and what it reveals — that the realm's policy grants creates
    // of this type — is what the create itself would reveal, and is no answer
    // about which cards exist.
    return await admittedWith(
      definition,
      target,
      pairScope,
      bare ? { allowed: true } : { allowed: true, conditional: true },
      false,
    );
  } catch (e: unknown) {
    // Anything that is not a refusal is a fault rather than an answer, and the
    // check fails closed on it — one pair the realm could not decide, reported
    // as itself, rather than a request the caller cannot read at all.
    let refusal = refused(
      isOperationFailure(e) ? e.error.code : 'internal-error',
    );
    let readiness = isOperationFailure(e)
      ? await signInReadiness(core, check, who, scope).catch(() => undefined)
      : undefined;
    return readiness
      ? { ...refusal, answer: { ...refusal.answer, readiness } }
      : refusal;
  }
}

// What a visitor who isn't signed in, and who may read the realm, is told
// about a `callApi` the realm refused them that sends the caller's own key:
// that signing in is what it needs, since no grant can open such an operation
// to them. Anyone else is told nothing more than the refusal.
async function signInReadiness(
  core: OperationCore,
  check: CapabilityCheck,
  who: CapabilityCaller,
  scope: OperationScope,
): Promise<KeyReadiness | undefined> {
  if (
    !check.readiness ||
    who.caller.kind === 'user' ||
    who.coarseDeclined === 'all'
  ) {
    return undefined;
  }
  let definition = await resolveOperation(
    core,
    targetFor(core, check.target, check.operation),
    check.operation,
    scope.derive({ coarseDeclined: 'none' }),
  );
  return definition.base === 'callApi' &&
    definition.callApi?.slots.some(({ key }) => key === 'userKey')
    ? 'needs-sign-in'
    : undefined;
}

// Whether the `callApi` a pair names would have its credentials, as the realm
// server's sender reads its bindings. An operation that is not a `callApi`, or
// that sends no key, is ready as far as keys go. One whose declaration did not
// lower sends nothing, and a realm with no sender that can tell answers
// nothing, so neither carries an answer.
async function readinessOf(
  core: OperationCore,
  check: CapabilityCheck,
  definition: OperationDefinition,
  target: OperationTarget,
  who: CapabilityCaller,
  scope: OperationScope,
): Promise<KeyReadiness | undefined> {
  if (definition.base !== 'callApi') {
    return 'ready';
  }
  let request = definition.callApi;
  if (!request || definition.invalid) {
    return undefined;
  }
  if (request.slots.length === 0) {
    return 'ready';
  }
  let ask = core.callApi?.readiness?.bind(core.callApi);
  if (!ask) {
    return undefined;
  }
  let type = await resolvedTypeOf(core, target, scope);
  if (!type) {
    return undefined;
  }
  return await ask({
    realmURL: core.realmURL,
    type,
    operation: check.operation,
    ...(target.kind === 'instance' ? { instance: target.url } : {}),
    caller: who.caller.kind === 'user' ? who.caller.actor : undefined,
    ...(who.caller.kind !== 'user' && who.callApiAnonymous
      ? { anonymous: who.callApiAnonymous }
      : {}),
    request,
  });
}

// A query pair, answered as the search that runs the query would authorize it:
// `true` where the realm's policy composes a grant into it, `false` where the
// realm contributes no rows. It is never counted as admitted. Whether an
// archived realm answers such a search with its seal turns on whether the
// search would return a row, and a check runs no search to know.
async function searchDecision(
  core: OperationCore,
  on: CodeRef,
  operation: string,
  who: CapabilityCaller,
): Promise<PairDecision> {
  let scope = await principalQueryScope(
    core,
    { operation, types: [on], advisory: true },
    who.searchPrincipal,
  );
  return {
    answer: { allowed: scope.kind === 'scoped' },
    admitted: false,
  };
}

// The target as resolution reads it. An instance is canonicalized first, the
// same way and in the same place an envelope entry is, so a trailing slash or
// a query string names the card it hangs off here exactly as it does on the
// call this check is asked ahead of. A history operation reads a path, so the
// realm's root stays the root and a directory keeps its trailing slash, as
// the envelope keeps them.
function targetFor(
  core: OperationCore,
  target: string | ResolvedCodeRef,
  operation: string,
): OperationTarget {
  return typeof target === 'string'
    ? canonicalizeTarget(
        core,
        { kind: 'instance', url: target },
        isRealmPathOperation(operation)
          ? { rootNamesIndexCard: false, keepsDirectory: true }
          : {},
      )
    : { kind: 'type', codeRef: target, realm: core.realmURL };
}

function targetKey(target: string | ResolvedCodeRef): string {
  return typeof target === 'string'
    ? target
    : `${target.module}\u0000${target.name}`;
}

// The request body, read into the pairs the check answers.
//
// Refused as a whole where the body is not a list of pairs or carries more
// than the cap. Neither is one pair's problem: a caller that sent a malformed
// list gets to see that rather than a list of denials, and a caller over the
// cap has to send fewer rather than have the tail silently dropped — a
// truncated answer would read as "these are all denied" to the view driving
// off it.
//
// A body that asks only `grantedPaths` may leave `checks` out.
export function parseCapabilityChecks(body: unknown): CapabilityCheck[] {
  let { checks, grantedPaths: asked } = (body ?? {}) as {
    checks?: unknown;
    grantedPaths?: unknown;
  };
  if (checks === undefined && Array.isArray(asked)) {
    return [];
  }
  if (!Array.isArray(checks)) {
    throw invalidCapabilityRequest(
      `a capability check carries its pairs as "checks", an array of ` +
        `{ target, operation }`,
    );
  }
  if (checks.length > CAPABILITY_CHECK_CAP) {
    throw invalidCapabilityRequest(
      `a capability check carries at most ${CAPABILITY_CHECK_CAP} pairs, ` +
        `and this one carries ${checks.length}`,
    );
  }
  return checks.map((check, index) => parseCheck(check, index));
}

// Where a pair aims the create it asks about, as the pair names it.
function aimOf({
  directory,
  creationPath,
}: Pick<CapabilityCheck, 'directory' | 'creationPath'>): Pick<
  CapabilityCheck,
  'directory' | 'creationPath'
> {
  return {
    ...(directory === undefined ? {} : { directory }),
    ...(creationPath === undefined ? {} : { creationPath }),
  };
}

function parseCheck(check: unknown, index: number): CapabilityCheck {
  let { target, operation, readiness, directory, creationPath } = (check ??
    {}) as {
    target?: unknown;
    operation?: unknown;
    readiness?: unknown;
    directory?: unknown;
    creationPath?: unknown;
  };
  if (typeof operation !== 'string' || !operation) {
    throw invalidCapabilityRequest(
      `pair ${index} names no operation; each pair carries an operation name`,
    );
  }
  if (readiness !== undefined && readiness !== true) {
    throw invalidCapabilityRequest(
      `pair ${index} asks for readiness with something other than true`,
    );
  }
  let asks = readiness === true ? { readiness: true as const } : {};
  for (let [name, value] of [
    ['directory', directory],
    ['creationPath', creationPath],
  ] as const) {
    if (value !== undefined && typeof value !== 'string') {
      throw invalidCapabilityRequest(
        `pair ${index} names a ${name} that isn't a string`,
      );
    }
  }
  if (directory !== undefined && creationPath !== undefined) {
    throw invalidCapabilityRequest(
      `pair ${index} names both a directory and a creationPath; a create is ` +
        `aimed at one or the other`,
    );
  }
  let aim = aimOf({
    directory: directory as string | undefined,
    creationPath: creationPath as string | undefined,
  });
  if (typeof target === 'string' && target) {
    if (Object.keys(aim).length > 0) {
      throw invalidCapabilityRequest(
        `pair ${index} aims a stored card somewhere; only a pair about a type ` +
          `names a directory or a creationPath`,
      );
    }
    return { target, operation, ...asks };
  }
  let { module, name } = (target ?? {}) as { module?: unknown; name?: unknown };
  if (
    typeof module === 'string' &&
    module &&
    typeof name === 'string' &&
    name
  ) {
    return {
      target: { module: rri(module), name },
      operation,
      ...asks,
      ...aim,
    };
  }
  throw invalidCapabilityRequest(
    `pair ${index} names no target; a target is a card's URL or a type's ` +
      `{ module, name }`,
  );
}

// The request's `grantedPaths` questions, none where it asks none. They count
// against the cap together with the request's `pairs`, so a request asks at
// most `CAPABILITY_CHECK_CAP` questions of either kind.
export function parseGrantedPathsChecks(
  body: unknown,
  pairs: number,
): GrantedPathsCheck[] {
  let asked = (body as { grantedPaths?: unknown } | null)?.grantedPaths;
  if (asked === undefined) {
    return [];
  }
  if (!Array.isArray(asked)) {
    throw invalidCapabilityRequest(
      `a capability check carries its path questions as "grantedPaths", an ` +
        `array of { type, operation }`,
    );
  }
  if (pairs + asked.length > CAPABILITY_CHECK_CAP) {
    throw invalidCapabilityRequest(
      `a capability check carries at most ${CAPABILITY_CHECK_CAP} pairs and ` +
        `path questions together, and this one carries ${pairs + asked.length}`,
    );
  }
  return asked.map((question, index) => {
    let { type, operation } = (question ?? {}) as {
      type?: unknown;
      operation?: unknown;
    };
    if (typeof operation !== 'string' || !operation) {
      throw invalidCapabilityRequest(
        `path question ${index} names no operation`,
      );
    }
    let { module, name } = (type ?? {}) as { module?: unknown; name?: unknown };
    if (
      typeof module !== 'string' ||
      !module ||
      typeof name !== 'string' ||
      !name
    ) {
      throw invalidCapabilityRequest(
        `path question ${index} names no type; a type is { module, name }`,
      );
    }
    return { type: { module: rri(module), name }, operation };
  });
}

// Under which paths the caller may invoke each operation on each type, in the
// order asked, or undefined for a caller whose permissions don't let them read
// the realm, who is told nothing about its paths (ADR 038 §1.7). A reader who
// reads only through the policy's grants is such a caller: they may see only
// part of the realm, and a list could name directories they can't otherwise
// see.
//
// An operation the caller's permissions allow is theirs at every path, as
// the policy is never asked about it. One their permissions decline is
// answered from the policy's grants (`grantedPaths`), and one the realm
// refuses them whatever a grant says, such as a write by a session that may
// only read, at none. An operation that doesn't resolve on the type is
// granted nowhere.
export async function listGrantedPaths(
  core: OperationCore,
  questions: readonly GrantedPathsCheck[],
  who: CapabilityCaller,
): Promise<GrantedPathsAnswer[] | undefined> {
  if (who.coarseDeclined === 'all') {
    return undefined;
  }
  let scope = newOperationScope(core, {
    caller: who.caller,
    advisory: true,
    coarseDeclined: 'none',
  });
  let outcomes = await settledWithin(STAGING_WIDTH, questions, (question) =>
    pathsFor(core, question, who, scope),
  );
  return questions.map((question, index) => {
    let outcome = outcomes[index];
    return {
      ...question,
      // A question the realm couldn't answer is granted nowhere, as a pair it
      // can't decide is denied.
      paths: outcome.status === 'fulfilled' ? outcome.value : 'none',
    };
  });
}

async function pathsFor(
  core: OperationCore,
  { type, operation }: GrantedPathsCheck,
  who: CapabilityCaller,
  scope: OperationScope,
): Promise<GrantedPathsAnswer['paths']> {
  let definition: OperationDefinition;
  if (isRealmPathOperation(operation)) {
    // A history operation runs on a path, never on a type, so it isn't
    // resolved on one: `RealmPath` alone carries it.
    if (!(await namesRealmPath(core, type))) {
      return 'none';
    }
    definition = { base: operation as BaseOperation, deterministic: true };
  } else {
    try {
      definition = await resolveOperation(
        core,
        { kind: 'type', codeRef: type, realm: core.realmURL },
        operation,
        scope,
      );
    } catch {
      return 'none';
    }
  }
  // An operation that reads `actor()` has no actor to read for a caller who
  // isn't signed in, so the realm refuses it to them wherever it would run.
  if (who.caller.kind !== 'user' && needsActor(definition)) {
    return 'none';
  }
  let write = travelsAsWrite(definition.base);
  let declined =
    who.coarseDeclined === 'writes' || who.writesDeclinedOutright === true;
  if (!write || !declined) {
    return 'every';
  }
  if (who.writesRefused) {
    return 'none';
  }
  // A create from a caller whose writes the realm declines outright is
  // committed as a non-reader's, whose card the realm places itself: it
  // lands only at the root, beneath its type's directory, whatever a grant
  // names. So no path is theirs to choose, and their `checks` pair for the
  // type says whether they may create it there.
  if (who.writesDeclinedOutright && definition.base === 'create') {
    return 'none';
  }
  let answer = await grantedPaths(core, {
    operation,
    type,
    actor: who.caller.kind === 'user' ? who.caller.actor : ANONYMOUS_ACTOR,
    anonymousRequest: who.anonymousRequest,
  });
  return answer.kind === 'prefixes'
    ? answer.prefixes.map((prefix) => prefix.path)
    : answer.kind;
}

// Whether `type` is `RealmPath` itself, judged by the key of the ref as it
// resolves, as the policy compile judges a rule's type. `RealmPath` is no
// card, so it records no adoption chain to judge it by.
async function namesRealmPath(
  core: OperationCore,
  type: CodeRef,
): Promise<boolean> {
  let resolved = core.resolveCodeRef(type, new URL(core.realmURL));
  if (!resolved || !core.policy) {
    return false;
  }
  return await isRealmPathRef(core.policy, resolved);
}

function invalidCapabilityRequest(detail: string): OperationFailure {
  return new OperationFailure({
    status: 400,
    code: 'invalid-params',
    title: 'Invalid capability check',
    detail,
  });
}
