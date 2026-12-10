import type { CompiledOperationGrant, CompiledPolicyRule } from './policy.ts';
import type { OperationFailure } from './types.ts';

// ============================================================================
// What the policy gate did on the way to one decision.
//
// The gate decides and says nothing about how: a refusal is written to carry
// nothing, and an admission carries only the grant that admitted it. An
// explain has to report the rest, and reporting it from anything but the gate
// itself would be a second implementation of the gate that could drift from
// the first. So the gate records into a trace when the operation scope it is
// handed carries one, at the points where it decides, and an explain reads the
// trace back. A capability check reads one back too, for the one thing it
// needs to know of a refusal: whether the gate refused a query, which the
// search that runs it decides instead. Nothing else makes a scope that
// carries one, so an invocation records nothing and pays nothing for it.
// ============================================================================

// Why the gate refused, where it refused before any predicate said so.
export type GateTraceRefusal =
  // An operation no policy may grant: declared `nonGrantable` on the target's
  // type or one it descends from, or an explain, which no grant reaches.
  | 'non-grantable'
  // A query, which the gate never grants because the search that runs it is
  // where its grants are judged.
  | 'query-lane'
  // Any operation on the realm's policy card or on its config card, or one
  // that reads, changes or mints any policy card.
  | 'authorization-infrastructure'
  // An update of the script file a switched-on automation names, which only
  // the realm's direct writers may change (ADR 028 §1.2).
  | 'automation-script'
  // The target is nothing a rule can be matched against for this operation:
  // a card whose index row records an error, so its type is unknown; a file,
  // for anything but a read of its stored bytes or an update a grant with no
  // `where` admits; or stored bytes with no type to match, which is what an
  // empty path is.
  | 'unmatchable-target'
  // No rule governing the target's type has a grant for the operation.
  | 'no-grant'
  // Grants name the operation, but none has both its own paths and its
  // rule's covering the target's path, or where the create would store its
  // card.
  | 'outside-paths'
  // A grant opens the operation to a caller who isn't signed in, but the
  // operation as the target's type resolves it reads `actor()`, which such a
  // caller has none of, so it is refused before it runs.
  | 'reads-actor';

// What a predicate said when the gate evaluated it.
export type GateTraceOutcome = 'held' | 'did-not-hold' | 'threw';

export class GateTrace {
  // Every rule whose type is in the target's adoption chain, in policy order,
  // each with the grants in it that name the operation.
  readonly rules: {
    policyRule: CompiledPolicyRule;
    grants: CompiledOperationGrant[];
  }[] = [];
  readonly outcomes = new Map<CompiledOperationGrant, GateTraceOutcome>();
  // Set on an explain's trace, which reports every rule matching the
  // target's type, with each grant's outcome. So the gate reads the target
  // before it matches a grant's paths, which it otherwise matches first
  // (ADR 038 §1.3). A capability check's trace is read only for why the gate
  // refused, which that order doesn't change.
  readonly explains: boolean;

  constructor({ explains = false }: { explains?: boolean } = {}) {
    this.explains = explains;
  }

  // The grants among `rules` whose paths, or whose rule's paths, don't cover
  // the target, which the gate set aside without evaluating.
  readonly outsideItsPaths = new Set<CompiledOperationGrant>();
  refusal: GateTraceRefusal | undefined;
  // How resolving the operation refused, before the gate was reached: no such
  // operation on the target's type, one its type does not carry, or one that
  // did not lower. A caller the ACL declined outright is told the gate's
  // refusal instead, so this is the only place the reason survives.
  resolutionFailure: OperationFailure | undefined;

  resolutionRefused(failure: OperationFailure) {
    this.resolutionFailure ??= failure;
  }

  policyRuleMatched(
    policyRule: CompiledPolicyRule,
    grants: CompiledOperationGrant[],
  ) {
    this.rules.push({ policyRule, grants });
  }

  evaluated(grant: CompiledOperationGrant, outcome: GateTraceOutcome) {
    this.outcomes.set(grant, outcome);
  }

  outsidePaths(grant: CompiledOperationGrant) {
    this.outsideItsPaths.add(grant);
  }

  // The first refusal is the one the gate acted on. A later one would be a
  // path the gate did not reach.
  refused(refusal: GateTraceRefusal) {
    this.refusal ??= refusal;
  }
}
