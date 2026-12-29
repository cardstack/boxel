import type { CodeRef } from '../code-ref.ts';
import type { Definition } from '../definitions.ts';
import type { Filter } from '../query.ts';
import { policyFilterFromWire } from '../search-entry.ts';
import type { OperationCore } from './dispatch.ts';
import {
  unresolvableAsUndefined,
  type OperationQueryFilterTemplate,
} from './types.ts';
import {
  authorizationCardIds,
  matchingGrants,
  nonGrantableInChain,
  policyUnavailable,
  settleForSearch,
  type MatchedGrant,
} from './gate.ts';
import {
  elapsedMs,
  emitPolicySearchScope,
  recordSafely,
  type PolicySearchScopeEvent,
} from './telemetry.ts';
import { FIELD_KEYED_OPERATORS } from './policy-filter.ts';
import type { AnonymousRequest } from './anonymous-request.ts';
import { ANONYMOUS_ACTOR } from './anonymous-actor.ts';
import {
  opensToAnonymous,
  realmPolicyRef,
  type CompiledOperationGrant,
  type CompiledRealmPolicy,
  type MisreadingType,
} from './policy.ts';
import { lowerQueryOperation } from './query.ts';
import {
  noteGateDecision,
  type GateOutcome,
} from '../realm-procedures/call-telemetry.ts';

// ============================================================================
// What a realm's policy contributes to a search.
//
// The gate decides a single-instance operation by reading the card it names. A
// query names no card: it names a shape, and the rows that answer it are
// whatever the index holds. Judging a policy per row would mean reading every
// candidate and discarding the ones the predicate refuses, which is the one
// thing paging cannot survive. So a query grant's predicate was compiled to a
// search filter when the policy was, and a search the policy scopes runs that
// filter alongside the caller's own.
//
// This is the lookup half: which filters a policy contributes to one
// invocation, in the grammar the engine runs. Composing them into the query
// the search runs is `policyScopedQuery`, which lives with the rest of the
// search grammar.
//
// Two rules decide what contributes:
//
// - Only a grant on the invoked operation. A grant names an operation, and a
//   query runs under the name it was invoked with, so a grant on `read` never
//   contributes. Reading a card whose id you were given and enumerating every
//   card of a type are different powers, and a type meant to be both carries
//   two grants whose predicates may well differ. An ad-hoc search runs under
//   the base name `query`, so a grant on a named query never contributes to
//   one either: granting a saved search is not granting the freedom to write
//   any filter over its type.
// - Only a grant that compiled a filter. A grant whose predicate has none is
//   recorded as `policy-not-filterable` when the policy compiles, and it
//   contributes nothing here rather than widening the search to rows it cannot
//   judge. Its single-instance evaluation is untouched.
//
// A grant whose predicate reads nothing of the card, such as
// `realmConfig("reviewers") | any(. == actor())`, compiled a filter too: every
// card of its rule's type, which it contributes only where the predicate holds
// for this search's caller. Such a predicate says who the caller is and
// nothing about any card, so it holds or fails for every row alike. It is run
// once per search, before anything is composed, the way the gate runs it for
// one card, and no row is judged. Where it holds, the filter admits exactly the
// rows the predicate would; where it fails or throws, the grant contributes
// nothing.
//
// A caller with nothing to contribute is scoped to nothing rather than to
// everything: an absent grant is a refusal here, as it is at the gate.
//
// A policy that did not compile as a whole grants nothing, and yet is not a
// refusal. What it would grant is unknown: the realm names a policy and cannot
// read it as one. So the query is refused with the gate's own 500, rather than
// answered as though the policy granted nothing, and a federated search counts
// the realm as one that did not answer.
//
// Authorization infrastructure is outside the grant model here as it is at
// the gate. A query declared `nonGrantable` contributes nothing, however the
// compiled policy came to grant it, and so does one a type anywhere up the
// queried type's chain declares `nonGrantable` under the same name: a subclass
// cannot make grantable what the type it extends kept out of a policy's
// reach.
//
// Nor does any grant find the cards that hold a realm's authorization. The
// gate refuses a grant every operation on the realm's config card, on the card
// its policy key names, and on any policy card. A search never passes the
// gate, though, and a grant on a type those cards descend from, `CardDef` say,
// compiles to a filter their rows match. So every filter a scope carries
// leaves their rows out, whichever grant it came from: the two named cards by
// id, and a policy card by the `RealmPolicy` its row's adoption chain holds.
// The chain is what covers a draft no key names, and a policy card another
// realm's key names that is stored in this one. A declaration can't do this:
// `query` is a reserved name no type may mark `nonGrantable`, and a search on
// `CardDef` never reads `RealmPolicy`'s declarations anyway.
//
// A card's `.json` is indexed a second time as a file row, whose id ends in
// `.json` and whose chain is a file type's, so neither arm matches it. No
// grant reaches one: only a card type carries `query`, so every compiled
// filter is anchored on a card type, and a file row's chain holds none.
//
// What this excludes is rows a filter matches. A row the filter admits is
// served with its whole link closure, as a granted read is, and that closure
// carries a policy card or the config card the row links to. Nothing here
// narrows it. How far a grant reaches past its rows is an authoring
// constraint rather than an enforced boundary: a named query may declare a
// narrower `links`, and an ad-hoc search serves the full closure. The one
// exception is a caller who isn't signed in: their search leaves out each
// linked card in the realm they may not read or whose code they may not
// load, and every relationship naming one (ADR 062 §1.5,
// `SearchOpts.anonymousVisitor`).
// ============================================================================

// What a policy says about one caller's query. A realm the caller reads
// coarsely is never asked: a policy widens what the ACL refused, and has
// nothing to add to what it allowed.
export type PolicyQueryScope =
  // The grants that admit this query, as the filter each one admits. Never
  // empty: a scope with no filter is a denial, since composing zero filters
  // would leave the caller's query running unscoped.
  | { kind: 'scoped'; filters: Filter[] }
  // No grant admits this query here. The realm contributes no rows.
  | { kind: 'denied' };

const DENIED: PolicyQueryScope = { kind: 'denied' };

// Who a search runs for. A realm-authority principal is a session a realm
// renders its own cards under (`TokenClaims.realmAuthority`). An anonymous
// principal is a request that authenticated nobody, which the realm admitted
// because its policy opens `query` to such callers. Any other is the user its
// session names, including a render a user asked for.
//
// An anonymous principal carries the request's anonymous admission: only the
// grants it lets the caller's address in through scope the search, and the
// ones that do are recorded on it, so the search is counted against one of
// them.
export type SearchPrincipal =
  | { kind: 'user'; user: string }
  | { kind: 'realm-authority'; user: string }
  | { kind: 'anonymous'; request: AnonymousRequest };

// Who a search's grants are judged for: a signed-in user, or a caller who
// isn't signed in, through the request's anonymous admission.
type Searcher =
  | { kind: 'user'; actor: string }
  | { kind: 'anonymous'; request: AnonymousRequest };

// The principal a request authenticated as, or none for a request that
// authenticated nobody.
export function searchPrincipal(
  user: string | undefined,
  realmAuthority: boolean | undefined,
): SearchPrincipal | undefined {
  if (user === undefined) {
    return undefined;
  }
  return realmAuthority
    ? { kind: 'realm-authority', user }
    : { kind: 'user', user };
}

// Raised when a policy is asked what it grants a realm-authority principal.
//
// The search a realm's own render sends runs as a realm-authority principal,
// and what that render produces is cached and served to every viewer. A policy fragment composed
// into that search would make the render per-actor: rows missing, or rows
// only one user may see, in HTML everyone receives. Nothing would fail, so
// this is raised instead of answering, and it is never caught as a denial.
// The routes keep a realm-authority principal away from every policy, so
// raising it means that wiring broke.
export class RealmAuthorityPolicyScopeError extends Error {
  constructor(realmURL: string, operation: string) {
    super(
      `a policy fragment was about to be composed for a realm-authority ` +
        `session: the search for "${operation}" in ${realmURL} runs under ` +
        `the realm's own authority, which no policy scopes`,
    );
    this.name = 'RealmAuthorityPolicyScopeError';
  }
}

// What this realm's policy contributes to `operation` invoked on `types` by
// `principal`. The core is the realm's own, bound to its own authority, as the
// gate's is: a policy card commonly lives in a realm the caller cannot read.
//
// `principal` is required rather than optional. A policy grants by who is
// asking, so a request that authenticated nobody is judged only as an
// anonymous principal, which the realm makes of one only where its policy
// opens `query` to such callers, and only by the grants that opt in to them.
// A realm-authority principal is not someone asking, and is refused with
// `RealmAuthorityPolicyScopeError` before any type is judged or the policy is
// read.
//
// A search on no type at all has no rules to consult, so it is denied without
// reading the policy. One on several types — an ad-hoc search whose filter
// takes any of several anchored branches — is judged type by type, and what
// each type's grants admit is confined to that type's cards, so each type
// contributes exactly what a search on it alone would. A grant compiled on a
// type the several share is anchored on that shared type, and unconfined it
// would reach, through the type it was matched for, the cards of one whose
// own judgment refused them — a type the realm cannot resolve, say.
//
// Each call is recorded on `boxel:operations` as one `policy-search-scope`
// line: the realm, the grants that contributed a filter, and how long judging
// them took (see `SearchScopeRecording`).
const SCOPE_GATE_OUTCOME: Record<
  PolicySearchScopeEvent['outcome'],
  GateOutcome
> = {
  scoped: 'allow',
  none: 'deny',
  failed: 'error',
};

export async function policyQueryScope(
  core: OperationCore,
  invocation: {
    operation: string;
    types: readonly CodeRef[];
    principal: SearchPrincipal;
  } & SearchScopeRecording,
): Promise<PolicyQueryScope> {
  let { operation, types, principal } = invocation;
  if (principal.kind === 'realm-authority') {
    throw new RealmAuthorityPolicyScopeError(core.realmURL, operation);
  }
  let started = performance.now();
  let contributed: MatchedGrant[] = [];
  let record = (outcome: PolicySearchScopeEvent['outcome']) => {
    if (invocation.advisory) {
      return;
    }
    // The procedure call the search runs in reports this judgment on its own
    // line, as the gate's: a scope that admits some cards as an allow, one
    // that admits none as a denial, and a failure as a fault. An explain
    // decides nothing for the call it runs in.
    if (!invocation.hypothetical) {
      noteGateDecision(SCOPE_GATE_OUTCOME[outcome], elapsedMs(started));
    }
    recordSafely('policy-search-scope', () =>
      emitPolicySearchScope({
        kind: 'policy-search-scope',
        realmURL: core.realmURL,
        actor: principal.kind === 'user' ? principal.user : null,
        operation,
        types: types.map(typeLabel).join(','),
        transport: invocation.transport ?? 'search',
        outcome,
        rules: [
          ...new Set(contributed.map(({ policyRule }) => policyRule.path)),
        ].join(','),
        grants: contributed.map(({ grant }) => grant.path).join(','),
        evaluationMs: elapsedMs(started),
        hypothetical: invocation.hypothetical ?? false,
      }),
    );
  };
  let scope: PolicyQueryScope;
  try {
    scope = await scopeFor(
      core,
      operation,
      types,
      principal.kind === 'user'
        ? { kind: 'user', actor: principal.user }
        : { kind: 'anonymous', request: principal.request },
      contributed,
    );
  } catch (e: unknown) {
    record('failed');
    throw e;
  }
  if (scope.kind !== 'scoped') {
    contributed.length = 0;
  }
  record(scope.kind === 'scoped' ? 'scoped' : 'none');
  if (
    principal.kind === 'anonymous' &&
    !invocation.advisory &&
    !invocation.hypothetical
  ) {
    for (let { grant } of contributed) {
      await principal.request?.admittedThrough(grant);
    }
  }
  return scope;
}

// How a search-lane call is recorded. `transport` names the surface the search
// arrived on, `search` where unsaid. An explain's call is `hypothetical`, and a
// capability check's is `advisory`, which records nothing: it asks what a
// search would admit at the rate a view renders, and its own line counts it.
export interface SearchScopeRecording {
  transport?: PolicySearchScopeEvent['transport'];
  hypothetical?: boolean;
  advisory?: boolean;
}

// A type as a search-lane record names it.
function typeLabel(type: CodeRef): string {
  return 'module' in type && 'name' in type
    ? `${type.module}/${type.name}`
    : JSON.stringify(type);
}

// What `policyQueryScope` answers, with the grants that contributed a filter
// pushed onto `contributed`, type by type in the order the search names them.
async function scopeFor(
  core: OperationCore,
  operation: string,
  types: readonly CodeRef[],
  searcher: Searcher,
  contributed: MatchedGrant[],
): Promise<PolicyQueryScope> {
  let distinct = [
    ...new Map(types.map((type) => [JSON.stringify(type), type])).values(),
  ];
  if (distinct.length === 0) {
    return DENIED;
  }
  if (distinct.length === 1) {
    return await withoutAuthorization(
      core,
      await typeScope(core, operation, distinct[0], searcher, contributed),
    );
  }
  // Each type's contributions are kept apart while the types are judged at
  // once, and joined in order after, so a record's grants do not depend on
  // which lookup finished first.
  let perType = distinct.map((): MatchedGrant[] => []);
  let scopes = await Promise.all(
    distinct.map((on, index) =>
      typeScope(core, operation, on, searcher, perType[index]),
    ),
  );
  contributed.push(...perType.flat());
  let filters: Filter[] = [];
  for (let [index, scope] of scopes.entries()) {
    if (scope.kind === 'scoped') {
      filters.push({ on: distinct[index], any: scope.filters });
    }
  }
  return await withoutAuthorization(
    core,
    filters.length > 0 ? { kind: 'scoped', filters } : DENIED,
  );
}

// `scope`, with every filter it carries leaving out the rows of the cards that
// hold the realm's authorization. A scope with no filter to narrow reads no
// pointer.
async function withoutAuthorization(
  core: OperationCore,
  scope: PolicyQueryScope,
): Promise<PolicyQueryScope> {
  if (scope.kind !== 'scoped') {
    return scope;
  }
  let infrastructure = [
    ...(await authorizationCardIds(core)).map((id) => ({ eq: { id } })),
    { type: realmPolicyRef },
  ];
  return {
    kind: 'scoped',
    filters: scope.filters.map((filter) => excluding(filter, infrastructure)),
  };
}

// `filter`, less every row any of `excluded` matches.
function excluding(filter: Filter, excluded: Filter[]): Filter {
  return excluded.length === 0
    ? filter
    : { every: [filter, { not: { any: excluded } }] };
}

// What this realm's policy contributes to a search `principal` sends, where
// the request may have authenticated nobody. A user is judged by every grant,
// and an anonymous principal by the grants that opt in to callers who aren't
// signed in. A request that authenticated nobody and that the realm didn't
// admit as an anonymous principal has no grant to be judged by. A
// realm-authority principal is a render, and what a render produces is served
// to every viewer, so it reads what the ACL grants it and the policy is never
// asked about it.
export async function principalQueryScope(
  core: OperationCore,
  invocation: {
    operation: string;
    types: readonly CodeRef[];
  } & SearchScopeRecording,
  principal: SearchPrincipal | undefined,
): Promise<PolicyQueryScope> {
  return principal?.kind === 'user' || principal?.kind === 'anonymous'
    ? await policyQueryScope(core, { ...invocation, principal })
    : DENIED;
}

// What the policy contributes to `operation` on the one type `on`.
async function typeScope(
  core: OperationCore,
  operation: string,
  on: CodeRef,
  searcher: Searcher,
  contributed: MatchedGrant[],
): Promise<PolicyQueryScope> {
  let policy = await core.policy?.compiledPolicy();
  if (!policy) {
    return DENIED;
  }
  // Before the type is resolved, as the gate refuses before its target
  // resolves, so the refusal says nothing about the type.
  if (policy.uncompilable) {
    throw policyUnavailable();
  }
  let entry = await targetTypeEntry(core, on);
  if (!entry?.types) {
    return DENIED;
  }
  // Refused before any rule is matched, as the gate refuses it.
  if (ownDeclaration(entry.definition, operation)?.nonGrantable) {
    return DENIED;
  }
  let granted = await grantFilters(
    policy,
    entry.types,
    operation,
    searcher,
    core,
  );
  if (granted.length === 0) {
    return DENIED;
  }
  // Only once a grant would contribute, as at the gate, so a query nothing
  // grants pays no definition reads for a refusal it was getting anyway. The
  // chain starts at the queried type, whose own declaration was read above.
  if (await nonGrantableInChain(core, entry.types, operation, 1)) {
    return DENIED;
  }
  contributed.push(...granted.map(({ matched }) => matched));
  return { kind: 'scoped', filters: granted.map(({ filter }) => filter) };
}

// The definition-cache entry of the type a query names: its definition, and
// the adoption chain recorded beside it — the type and every type it descends
// from. A rule on an ancestor governs the query the way it governs that type's
// cards, and the chain is what the gate matches a rule against too, so the two
// answer from one reading of what the type is.
//
// A type the realm cannot resolve has no chain and nothing to match a rule
// against, so it matches none rather than all.
async function targetTypeEntry(
  core: OperationCore,
  on: CodeRef,
): Promise<{ definition?: Definition; types?: string[] } | undefined> {
  let resolved = core.resolveCodeRef(on, new URL(core.realmURL));
  if (!resolved) {
    return undefined;
  }
  return await unresolvableAsUndefined(() =>
    core.definitionLookup.lookupDefinitionEntry(resolved),
  );
}

// The operation a type declares under `name` itself, as opposed to a built-in
// behavior of that name nothing declared.
function ownDeclaration(
  definition: Definition | undefined,
  name: string,
): { nonGrantable?: true } | undefined {
  let operations = definition?.operations;
  return operations && Object.prototype.hasOwnProperty.call(operations, name)
    ? operations[name]
    : undefined;
}

// Every matching grant's filter, with the caller filled in, in the grammar the
// engine runs, each comparison in it kept from judging a card whose type reads
// the compared path differently from the rule's type. For a caller who isn't
// signed in, only a grant whose `where` names them matches, through the filter
// it reads as for them, and only where the request's anonymous admission lets
// their address in through it. A grant whose predicate reads nothing of the
// card contributes its settled filter only where that predicate holds for the
// caller.
//
// A compiled filter stands the caller as the `{ $ref: 'actor' }` marker a
// declared query uses, so filling one in is the substitution a named query
// already runs. It goes through that same lowering, which also checks what
// comes out against the search grammar before it can reach the engine, and is
// then read the way a request's filter is read. A filter that does not survive
// either step throws here, where the realm it belongs to is still known,
// rather than composing nothing into the search it scopes.
async function grantFilters(
  policy: CompiledRealmPolicy,
  types: string[],
  operation: string,
  searcher: Searcher,
  core: OperationCore,
): Promise<{ filter: Filter; matched: MatchedGrant }[]> {
  let matched = await matchingGrants(policy, types, operation, core.policy!);
  // A caller who isn't signed in is scoped only by the grants that may admit
  // them. A grant whose rate limit their address has used up scopes a type
  // only where no grant with budget left scopes it: a search can't tell which
  // grant admits each row, so it can't fall back row by row the way the gate
  // does card by card. A type such a grant alone scopes keeps it, and the
  // search is then answered as over that grant's limit.
  if (searcher.kind === 'anonymous') {
    let { withBudget, spent } = searcher.request.admitting(
      matched.filter(({ grant }) => opensToAnonymous(grant)),
      ({ grant }) => grant,
    );
    matched = withBudget.length > 0 ? withBudget : spent;
  }
  let filters: { filter: Filter; matched: MatchedGrant }[] = [];
  for (let candidate of matched) {
    let { grant } = candidate;
    let filter =
      (searcher.kind === 'user' ? grant.filter : grant.anonymousFilter) ??
      (await settledFilter(core, candidate, searcher));
    if (!filter) {
      continue;
    }
    let bound = lowerQueryOperation(
      { base: 'query', query: { filter } },
      { actor: searcher.kind === 'user' ? searcher.actor : ANONYMOUS_ACTOR },
    );
    if (!bound.filter) {
      throw new Error(
        `a compiled query grant on "${operation}" lowered to no filter`,
      );
    }
    let scoped = withoutMisreadings(policyFilterFromWire(bound.filter), grant);
    // A grant limited to some paths, by its rule's or its own, admits only
    // the cards stored under both, so each narrows its filter, combined with
    // AND (ADR 038 §1.5). They travel in the filter, so an explain shows them
    // with the rest of it, each as its author wrote it.
    let pathConditions: Filter[] = [
      candidate.policyRule.paths,
      grant.paths,
    ].flatMap((paths) =>
      paths ? [{ paths: paths.prefixes.map((prefix) => prefix.source) }] : [],
    );
    filters.push({
      filter:
        pathConditions.length > 0
          ? { every: [scoped, ...pathConditions] }
          : scoped,
      matched: candidate,
    });
  }
  return filters;
}

// The settled filter of a grant whose predicate reads nothing of the card,
// where that predicate holds for this search's caller. Undefined where it
// doesn't hold, where it throws, and where the grant carries no settled filter
// for such a caller.
//
// Loading the evaluator and reading the realm's settings are the realm's own
// work, and a failure of either propagates, as it does from the gate (see
// `evaluate`). The realm's own search fails with a server error, as any
// operation does when the gate can't judge it, and a federated search answers
// without this realm's rows and is marked incomplete. Composing nothing instead would answer a
// caller the predicate holds for with an empty search that reports no fault.
async function settledFilter(
  core: OperationCore,
  matched: MatchedGrant,
  searcher: Searcher,
): Promise<OperationQueryFilterTemplate | undefined> {
  let filter =
    searcher.kind === 'user'
      ? matched.grant.settledFilter
      : matched.grant.anonymousSettledFilter;
  if (!filter) {
    return undefined;
  }
  let actor = searcher.kind === 'user' ? searcher.actor : ANONYMOUS_ACTOR;
  return (await settleForSearch(core, matched, actor)) === 'holds'
    ? filter
    : undefined;
}

// `filter` with each comparison of a path some type reads differently kept
// from judging that type's cards, which the index holds a reading of that the
// predicate never makes. Where the comparison would admit a card, it admits
// none of those. Under a `not`, where it would refuse one, it refuses all of
// them. So for such a card the filter holds only when it would hold whatever
// the path read, and the rest of the filter still judges the card: an `or`
// whose other branch reads a path the type declares alike still admits it. A
// filter with nothing misread is `filter` itself, untouched.
export function withoutMisreadings(
  filter: Filter,
  grant: Pick<CompiledOperationGrant, 'misreadingTypes'>,
): Filter {
  let byPath = new Map(
    (grant.misreadingTypes ?? []).map(({ path, types }) => [path, types]),
  );
  if (byPath.size === 0) {
    return filter;
  }
  let guard = (node: Filter, positive: boolean): Filter => {
    if ('any' in node) {
      return {
        ...node,
        any: node.any.map((branch) => guard(branch, positive)),
      };
    }
    if ('every' in node) {
      return {
        ...node,
        every: node.every.map((branch) => guard(branch, positive)),
      };
    }
    if ('not' in node) {
      return { ...node, not: guard(node.not, !positive) };
    }
    let compared = node as Partial<
      Record<(typeof FIELD_KEYED_OPERATORS)[number], object>
    >;
    let types = FIELD_KEYED_OPERATORS.flatMap((operator) =>
      Object.keys(compared[operator] ?? {}),
    ).flatMap((path) => byPath.get(path) ?? []);
    if (types.length === 0) {
      return node;
    }
    let misread: Filter = { any: types.map(cardsOf) };
    return positive
      ? { every: [node, { not: misread }] }
      : { any: [node, misread] };
  };
  return guard(filter, true);
}

// The cards whose own type is `type`, or descends from it without having
// redeclared the path back.
function cardsOf({ type, except }: MisreadingType): Filter {
  return except
    ? {
        every: [
          { type },
          { not: { any: except.map((kept) => ({ type: kept })) } },
        ],
      }
    : { type };
}
