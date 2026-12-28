import { v4 as uuidV4 } from 'uuid';
import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { isFilterRefersToNonexistentTypeError } from '../definition-lookup.ts';
import { codeRefFromInternalKey, trimExecutableExtension } from '../index.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import type { InstanceOrError } from '../index-query-engine.ts';
import type { LocalPath } from '../paths.ts';
import {
  pathSpecifierMatches,
  type PathKind,
  type PathSpecifier,
} from '../path-specifier.ts';
import { isCardResource } from '../card-document-shape.ts';
import { now } from '../clock.ts';
import { logger } from '../log.ts';
import type { CardResource } from '../resource-types.ts';
import {
  extensionOfName,
  FILEDEF_CODE_REF_BY_EXTENSION,
} from '../file-def-code-ref.ts';
import { baseFileRef, realmPathRef, realmPathTypeKey } from '../constants.ts';
import { isModuleSource, policyFileDefCodeRef } from '../policy-file-def.ts';
import { routesForField } from '../searchable-routes.ts';
import { chainType } from './adoption-chain.ts';
import { localPathFor, pathsFor, realmPathOf } from './dispatch.ts';
import type { OperationCore, OperationScope } from './dispatch.ts';
import type { AnonymousRateLimit } from '../anonymous-access.ts';
import { ANONYMOUS_ACTOR } from './anonymous-actor.ts';
import { settleActingUser } from './grant-expressions.ts';
import type {
  ActingUserResolution,
  ActingUserResolver,
} from './anonymous-request.ts';
import type { AdmissionSubject, BxlMutationModule } from './executors.ts';
import type {
  GateTrace,
  GateTraceOutcome,
  GateTraceRefusal,
} from './gate-trace.ts';
import {
  elapsedMs,
  emitPolicyDecision,
  recordSafely,
  emitPolicySnapshotRead,
  type PolicyDecisionEvent,
  type PolicyDecisionReason,
} from './telemetry.ts';
import {
  opensToAnonymous,
  type CompiledOperationGrant,
  type CompiledPolicyPredicate,
  type CompiledPolicyRule,
  type CompiledRealmPolicy,
} from './policy.ts';
import {
  loadBxlTransform,
  type BxlTransformModule,
  type PreparedTransformProgram,
} from './transforms.ts';
import {
  OperationFailure,
  isDefinitionFreeBaseOperation,
  isRealmPathOperation,
  isWrite,
  travelsAsWrite,
  type BaseOperation,
  type OperationDefinition,
  type OperationTarget,
  isOperationFailure,
  unresolvableAsUndefined,
} from './types.ts';

// ============================================================================
// The policy gate.
//
// A realm's ACL answers "may this caller read the realm, or write it?". A
// realm's policy widens that answer for a caller the ACL declined. It is a
// list of rules, each naming a card type and granting operations on that
// type's instances, and each grant can carry a BXL predicate over the caller
// and the target. The question the gate asks is: may this caller invoke this
// operation on this target? The answer is yes when any matching rule has a
// grant for the invoked name whose predicate is absent or holds.
//
//   allow = ∃ rule ∈ policy
//             where rule.targetType is the target's type or an ancestor of it
//             ∧ ∃ grant ∈ rule.grants
//                  where grant.operation == the invoked name
//                  ∧ (grant.where is absent ∨ grant.where holds)
//
// Grants only union, so the order of rules and grants changes nothing.
//
// The gate runs only for a caller the ACL declined. A caller the ACL allowed
// is never judged by the policy. That is what keeps a policy from narrowing
// anything, and what keeps a realm writer editing their own realm from paying
// for a policy load or a predicate evaluation.
//
// Authorization infrastructure is outside the grant model. Were any of it
// writable through a grant, one grant could be made into every grant. Were any
// of it readable through one, a caller the realm admits only through grants
// could read the whole policy that judges them: every rule, whom it grants,
// and under which predicates. So an operation invoked on any of these is
// refused to every caller the ACL declined, however the compiled policy came to
// grant it:
//
// - An operation declared `nonGrantable` on the target's type, refused before
//   any rule is matched, or on any type the target's type descends from,
//   refused before a matching grant admits anything.
// - An explain, which answers what a refusal withholds, and a validate, which
//   reports what a policy compiles to, whatever their declarations say.
// - Any operation on the card the realm's policy key names: a read of it, a
//   read of its stored bytes, or a write.
// - Any operation on the realm's config card, which holds that key and the
//   settings a predicate reads through `realmConfig()`.
// - Any operation on a policy card, a card of `RealmPolicy` or a subtype of
//   it, under whatever name it is invoked, and any create that mints one,
//   refused before a matching grant admits anything. It does not matter
//   whether a realm's policy key names the card. A key can come to name a card
//   no key names today, and a card another realm's key names is that realm's
//   authorization wherever it is stored. The gate judges a stored card by its
//   index row, and a read of its stored bytes by those bytes. The write lock
//   judges a written card again by its stored bytes (see `StoredCardCheck`).
//
// Every way the gate can fail denies. A compiled policy with no rule for the
// type, a predicate that answers anything but `true`, and a target whose type
// the index cannot vouch for are each a refusal, never an opening. A policy the
// realm names but cannot load, and a predicate that throws, are faults in the
// policy rather than answers from it, so each is a 500 as well as a refusal.
//
// What a refusal tells the caller follows from whether the realm ACL lets them
// read the realm. One who may can list the realm anyway, and is told the gate
// refused them, or that a predicate threw. One who may not is told the target
// is not there, exactly as they are told of a target that is not (see
// `refusalForNonReader`).
//
// That holds for a predicate that throws, too. A predicate throws only against
// a card whose type a rule names: one that is stored or, for a create against a
// type, the one the create would mint. Whether it throws depends on that card's
// values. So a 500 would tell a caller who may not read the realm that such a
// card or type is there, and something about what a stored card holds:
// `(.title | tonumber) > 0` throws for a card whose title is not a number and
// is false for one whose title is a number no greater than zero. The fault is
// logged where the predicate throws, and an explain reports it, so a policy's
// author finds it there. A policy the realm cannot load is a 500 to every
// caller. For one who may not read the realm it is answered before the target
// resolves, and so says nothing about any target (see `loadPolicy`).
//
// A predicate reads the target's stored source, which is as fresh as the last
// write. One annotated `snapshot: true` that reads a computed value or a
// linked card's field is judged against the snapshot instead: the stored
// source with the target's index row laid under it (see `snapshotInput`).
// The row lags the stored source, so such a grant keeps deciding on what the
// card held when it was last indexed. Take someone off a roster a computed
// value reads, and they are admitted until the card is indexed again. That
// window is what the annotation accepts, at the gate and under the write lock
// alike, and a realm that needs a grant to stop admitting as soon as a card
// changes writes its predicate against the stored source.
//
// One thing still sets a refusal apart from a target that is not there, and it
// is not closed here: time. A refusal that evaluated a predicate takes longer
// than one that found no card, so a caller who measures carefully can tell the
// two apart.
//
// The gate never sees the target as the caller named it. It is handed the
// target as the realm resolved it, so a type is judged by the definition the
// realm's own index resolved and never by the ref in the request. That matters
// for a create, the one operation whose type comes from the caller: a caller
// who could have one type's grants consulted while creating another would have
// every grant the realm makes on any type.
//
// What a grant admits is the invocation, and the operation then runs as it
// runs for anyone. A granted `read` assembles the card's whole representation:
// its link closure, whatever the linked cards' types, and the results of its
// query-backed fields. So a grant on a type reaches every card that type's
// representation carries, and granting `read` on a type asserts that all of it
// is fit for every caller the grant admits. Nothing here narrows that reach,
// and that includes a policy card or the realm's config card that a granted
// card links to: the rules above refuse an operation invoked on one, not a card
// assembled into another's closure. A response's shape never depends on how
// its caller was authorized, so a narrower one has to be declared on the
// operation, for every caller alike.
// ============================================================================

// What the gate reads for a caller the realm ACL declined. The realm supplies
// it bound to its own authority. The policy card commonly lives in a realm the
// caller cannot read, so it is never read through the caller's request.
export interface OperationPolicyAccess {
  // The realm's compiled policy. Undefined for a realm with no policy.
  compiledPolicy(): Promise<CompiledRealmPolicy | undefined>;
  // Every key an index row could record this type under in its adoption
  // chain: the spelling the ref names, and the canonical one of the definition
  // it resolves to, which differ when the ref reaches the type through a
  // module that re-exports it.
  typeKeys(codeRef: ResolvedCodeRef): Promise<string[]>;
  // A relationship link as the target's stored source spells it, resolved
  // against the file that holds it. A predicate compares card identities, so
  // it reads each link the way a mutation program does.
  resolvedLink(selfLink: string, relativeTo: URL): string;
  // The URL of the card the realm's `policy` key names, or undefined for a
  // realm with no policy. Only the pointer: reading it loads nothing.
  policyCard(): Promise<string | undefined>;
  // Whether an adoption chain, as the index records one, is a policy card's:
  // a `RealmPolicy`'s or a subtype's. It is the answer the policy compiler
  // gets when it asks whether the card a key names is one.
  isPolicyCard(types: string[]): boolean;
  // A draft of the policy card `card`, compiled as this realm would compile
  // the card were it to hold `document` (see `compileDraftPolicy`), with the
  // URLs compiling read. Compiled afresh on every call and held by nothing,
  // so the realm's own policy is untouched by it.
  compileDraft(
    card: string,
    document: Record<string, unknown>,
  ): Promise<{ compiled: CompiledRealmPolicy; reads: string[] }>;
  // Whether `user`, the value a grant's `actingUser` produced, is a Matrix
  // user who may write the realm, as its ACL says now. A realm without it
  // admits no write by a caller who isn't signed in.
  checkActingUser?(
    user: string,
  ): Promise<{ user: string } | { failure: 'not-a-matrix-id' | 'no-write' }>;
  // The rate limit a grant counts callers who aren't signed in against where
  // it sets none: the platform's. An explain reports it.
  platformAnonymousRateLimit?(): AnonymousRateLimit;
  // Whether a switched-on automation in the realm names the file at `url` as
  // its script (ADR 028 §1.2). A realm without it has no switched-on
  // automations.
  namesAutomationScript?(url: URL): Promise<boolean>;
  // The files every switched-on automation in the realm names as its script,
  // by their path in the realm, for a caller that checks many files at once.
  automationScripts?(): Promise<ReadonlySet<string>>;
}

// The target as the gate judges it. It holds what the realm resolved, and
// nothing the caller named.
export type GateSubject =
  // A stored card, matched on the adoption chain its index row records.
  // `landing` is set where the operation is a create anchored on the card, and
  // is where the card it mints will be stored.
  | { kind: 'card'; url: URL; landing?: CreateLanding }
  // A type a create mints from, matched on the adoption chain the definition
  // cache records beside the definition the type resolved to: the type and
  // every type it descends from up to the root of its family, `CardDef` for a
  // card, so a rule on `CardDef` covers every create. A card's row goes one
  // step further, to `BaseDef`, but a rule on `BaseDef` compiles to no grants:
  // its entry is recorded as a field def, which carries no built-in operation
  // and declares none, so the compile drops each grant on it as
  // `unknown-operation`. A rule on any field def fares the same, but for an
  // operation that def declares itself. A type the realm cannot resolve never
  // gets here. Resolution refuses it first, as not found.
  //
  // `landing` is where the card the create mints will be stored, which is
  // what a grant's and its rule's paths are matched against. Without one, only
  // a grant with no path limit, in a rule with none, can admit the create.
  | { kind: 'type'; types: string[]; landing?: CreateLanding }
  // A stored path that names no card. Only a stored-bytes read and an update
  // that replaces the file's bytes are matched against one, and each resolves
  // what the path actually holds for itself: the extension table names a
  // file's type, but it does not name every stored file, and a card's own
  // document is addressed through one of those extensions too. Every other
  // behavior treats this as unmatched.
  | { kind: 'file'; url: URL }
  // A path in the realm that a history operation reads: a file, a directory
  // (its URL ends in `/`) or the realm's root, whatever it holds now. It is
  // matched on `RealmPath` alone, so only a rule naming `RealmPath` grants
  // one, and a grant's `where` reads nothing of it.
  | { kind: 'path'; url: URL }
  // A target no rule is matched against: a URL that does not parse.
  | { kind: 'unmatched' };

// Where a create's card will be stored, as the realm works it out from what
// the create sends, before anything is written: the directory the card's file
// lands in (`blog/BlogPost/`, or `BlogPost/` at the realm's root), and the file
// itself where its id is already fixed. The realm computes it with the same
// path math that stages the card (`createLanding` in `executors.ts`), so the
// gate judges the path the card is stored at, never one the caller claims.
export interface CreateLanding {
  directory: string;
  file?: string;
}

// A target's path in the realm, as a grant's paths are matched against it: a
// card by its stored `.json`, a file by its own path, and a create by where
// its card lands. `kind` says whether `path` names a file or a directory.
export interface TargetPath {
  path: string;
  kind: PathKind;
}

// What the gate reads of an invocation's scope: who the caller is, what the
// realm ACL declined, and the index rows a card's chain comes from. A create's
// proposed document is not among them, because it names the type the caller
// claims. A scope an explain or a capability check built also carries the
// trace the gate records into.
export type GateScope = Pick<
  OperationScope,
  | 'caller'
  | 'coarseDeclined'
  | 'peekInstance'
  | 'trace'
  | 'advisory'
  | 'route'
  | 'anonymousRequest'
  | 'erroredCardsByKnownType'
>;

// The gate's refusal. It carries nothing, since what a refusal says is the
// caller's to build from the target it asked about, and the gate has no
// target to build one from.
export const GATE_REFUSED = Object.freeze({ kind: 'refused' as const });

// The index holds no row for the card the gate was asked about. A caller who
// may read the realm is told so, as the operation would have told them; one
// who may not is told the same thing they are told of a card the gate
// refuses.
export const GATE_MISSING = Object.freeze({ kind: 'missing' as const });

// No grant admitted the invocation, and a predicate threw while the gate was
// deciding. That is a fault in the policy rather than an answer from it.
export const GATE_FAULTED = Object.freeze({ kind: 'faulted' as const });

// The ways the gate declines an invocation.
export type GateRefusal =
  | typeof GATE_REFUSED
  | typeof GATE_MISSING
  | typeof GATE_FAULTED;

// What judging a card by a set of grants' predicates answers: the grant that
// admits it, or why none does.
type Admission = MatchedGrant | typeof GATE_REFUSED | typeof GATE_FAULTED;

// One grant the gate matched, with the rule and the compiled policy it came
// from.
export interface MatchedGrant extends PolicyRuleGrant {
  policy: CompiledRealmPolicy;
}

// What the gate decided about one invocation.
export type GateDecision =
  // The realm ACL allowed the caller, or never judged the request. The policy
  // was not consulted.
  | { kind: 'coarse' }
  // A grant admits the invocation: a grant with no condition, or, for a read,
  // one whose predicate held against the target as it is stored now.
  | GrantedDecision
  // A write whose every matching grant carries a predicate. A write's
  // predicate has to judge the state the write will change, and only the
  // write lock holds that state still. So its predicates are not evaluated
  // here: they are carried to whatever takes the lock, which decides them
  // with `dischargePendingDecision`. Any one of them holding admits the write.
  | PendingDecision;

export interface GrantedDecision {
  kind: 'granted';
  grant: MatchedGrant;
  // What the gate matched, for the write lock's decision record.
  matchedOn?: MatchedOn;
  // For a write to a stored card, what the write lock judges that card by
  // before the write goes ahead.
  stored?: StoredCardCheck;
}

export interface PendingDecision {
  kind: 'pending';
  grants: MatchedGrant[];
  // What the gate matched, for the write lock's decision record.
  matchedOn?: MatchedOn;
  // The target type's definition-cache entry, which describes the source a
  // predicate reads.
  typeDefinition: Definition | undefined;
  // For a write to a stored card, what the write lock judges that card by
  // before it evaluates a predicate.
  stored?: StoredCardCheck;
}

// A stored card a grant admitted a write to, as the gate matched the grants,
// for the write lock to judge again.
//
// The gate reads a card's type off its index row, outside the lock, and the
// row can lag the card's stored bytes. A realm writer can replace a card's
// source through the card-source route, which answers before the card is
// indexed again. So under the lock, `dischargePendingDecision` reads the type
// named by the bytes the write stages against, and refuses the write when
// either of these holds:
//
// - The bytes name a type other than the one the grants were matched on. The
//   grants hold for that type, and a card of another type is not one they
//   admit.
// - The type they name is a policy card's, so the rule that keeps a grant off
//   every policy card holds against the bytes as well as the row. That covers
//   a card another realm's policy key names, which this realm's key rule does
//   not reach.
//
// A write the realm ACL allowed carries none of this and is never judged.
export interface StoredCardCheck {
  // The key the index recorded the card's own type under when the grants
  // were matched.
  matchedType: string;
  // Whether the policy-card rule judged this card's type at the gate, and so
  // judges it again under the lock. It does for every write but a named
  // create, which mints the type its declaration names and leaves the card it
  // is anchored on as it is. The gate judged that minted type from its
  // definition, which no stored card's bytes can change.
  changesCard: boolean;
}

// How often the gate loads a policy, evaluates a predicate and reads a
// definition, per core, and how many writes whose grants rest on predicates
// were decided under a write lock. A test asserts on these rather than on outcomes alone, since an
// outcome cannot show that a caller the ACL allowed never reached the policy,
// or that a read never reached a lock.
//
// `definitionLookups` counts the lookups that type a stored-bytes read's
// target, the one behavior resolved before any definition: one for the type a
// card's document names, or one for the `FileDef` a file's extension names,
// and for a core's first module read, one more for `FileDef`'s own key.
// It counts nothing else the gate reads — not the type of a card a pending
// create would mint, and not the field lookups a predicate's projection makes
// through the definition callback.
//
// `snapshotReads` counts the index rows read to judge a predicate against the
// snapshot. A predicate that reads the stored source alone reads none.
//
// `ancestorDefinitionReads` counts the definitions read to learn whether a
// type in a target's adoption chain declares an operation `nonGrantable`, at
// the gate and in the search lane alike. A chain whose answer is remembered
// reads none.
//
// `lockedTypeReads` counts the definition reads that type a stored card under
// the write lock: the type keys its bytes name, and the adoption chain the
// policy-card rule judges.
export interface PolicyGateStats {
  policyLoads: number;
  predicateEvaluations: number;
  pendingDischarges: number;
  definitionLookups: number;
  snapshotReads: number;
  ancestorDefinitionReads: number;
  lockedTypeReads: number;
}

const statsByCore = new WeakMap<OperationCore, PolicyGateStats>();

// What an operation reads of its target before acting on it, per core: each
// index row an operation scope peeks, once per URL, and each path whose
// stored bytes the gate reads to type them. A test reads it to show that a
// target refused for its path costs neither read.
const targetReadsByCore = new WeakMap<OperationCore, number>();

export function noteTargetRead(core: OperationCore): void {
  targetReadsByCore.set(core, (targetReadsByCore.get(core) ?? 0) + 1);
}

export function policyTargetReads(core: OperationCore): number {
  return targetReadsByCore.get(core) ?? 0;
}

export function policyGateStats(core: OperationCore): PolicyGateStats {
  let stats = statsByCore.get(core);
  if (!stats) {
    stats = {
      policyLoads: 0,
      predicateEvaluations: 0,
      pendingDischarges: 0,
      definitionLookups: 0,
      snapshotReads: 0,
      ancestorDefinitionReads: 0,
      lockedTypeReads: 0,
    };
    statsByCore.set(core, stats);
  }
  return stats;
}

// The refusal the gate gives. It names the operation and the target as the
// caller named them, and nothing the realm knows: not whether the target
// exists, not its type, and not what the policy holds. A caller who may read
// the realm is told it as a 403. One who may not is told the target is not
// there, which the realm decides where it serializes the refusal.
export function notPermitted(
  target: OperationTarget,
  name: string,
): OperationFailure {
  return new OperationFailure({
    ...(target.kind === 'instance' ? { id: target.url } : {}),
    status: 403,
    code: 'operation-not-permitted',
    title: 'Operation not permitted',
    detail:
      `operation "${name}" is not permitted on ` +
      (target.kind === 'instance'
        ? target.url
        : JSON.stringify(target.codeRef)),
  });
}

// The failure for a gate refusal of `target`, built from the target the
// caller asked about.
export function gateRefusal(
  core: OperationCore,
  refusal: GateRefusal,
  target: OperationTarget,
  name: string,
): OperationFailure {
  let named =
    target.kind === 'instance' ? target.url : JSON.stringify(target.codeRef);
  let id = target.kind === 'instance' ? { id: target.url } : {};
  switch (refusal.kind) {
    case 'missing':
      return new OperationFailure({
        ...id,
        status: 404,
        code: 'target-not-found',
        title: 'Not found',
        detail: `${named} does not exist in realm ${core.realmURL}`,
      });
    case 'faulted':
      return new OperationFailure({
        ...id,
        status: 500,
        code: 'policy-predicate-failed',
        title: 'Policy predicate failed',
        detail:
          `a predicate in the realm's policy failed while deciding whether ` +
          `operation "${name}" is permitted on ${named}`,
      });
    default:
      return notPermitted(target, name);
  }
}

// The realm's compiled policy, as the gate reads it. Undefined for a realm with
// no policy, or a core that cannot read one.
export interface LoadedPolicy {
  policy: CompiledRealmPolicy | undefined;
  // When the caller started loading it, a `performance.now()` reading, so the
  // gate's decision record counts the load as part of the decision.
  started?: number;
}

// Load the realm's compiled policy for a caller the realm ACL declined, and
// refuse with a 500 when the realm names a policy that did not compile as a
// whole. What such a policy grants is unknown rather than nothing: the realm
// names a policy and could not read it as one. A card missing from the index,
// a card that will not load, and a card whose rules cannot be read are the
// same refusal.
//
// For a caller who may not read the realm, this runs before the target
// resolves. That keeps the 500 independent of the target: answered only once a
// card had been found, it would tell such a caller which cards exist.
export async function loadPolicy(core: OperationCore): Promise<LoadedPolicy> {
  if (!core.policy) {
    return { policy: undefined };
  }
  policyGateStats(core).policyLoads++;
  let policy = await core.policy.compiledPolicy();
  if (policy?.uncompilable) {
    throw policyUnavailable();
  }
  return { policy };
}

// The refusal `loadPolicy` gives for a policy that did not compile, for a
// caller that has to give it before anything reaches the gate.
export function policyUnavailable(): OperationFailure {
  return new OperationFailure({
    status: 500,
    code: 'internal-error',
    title: 'Policy unavailable',
    detail: `the realm's policy could not be loaded`,
  });
}

// Decide whether a caller the realm ACL declined may invoke `name`, which
// resolved to `definition`, on `subject`. `typeDefinition` is the target
// type's definition-cache entry, which describes the stored source a predicate
// reads. `loaded` is the policy, where the caller already loaded it.
export async function gateOperation(
  core: OperationCore,
  subject: GateSubject,
  name: string,
  definition: OperationDefinition,
  typeDefinition: Definition | undefined,
  scope: GateScope,
  loaded?: LoadedPolicy,
): Promise<GateDecision | GateRefusal> {
  if (!declines(scope, definition.base)) {
    return { kind: 'coarse' };
  }
  let notes = decisionNotes(scope);
  let started = loaded?.started ?? performance.now();
  let decision: GateDecision | GateRefusal;
  try {
    decision = await decide(
      core,
      subject,
      name,
      definition,
      typeDefinition,
      scope,
      loaded,
      notes,
    );
  } catch (e: unknown) {
    if (notes) {
      recordDecision(core, scope, name, definition.base, notes, started, {
        decidedAt: 'gate',
        failed: e,
      });
    }
    throw e;
  }
  if (notes) {
    recordDecision(core, scope, name, definition.base, notes, started, {
      decidedAt: 'gate',
      decision,
    });
  }
  return decision;
}

// The gate's decision for a caller the realm ACL declined, with what it
// matched and evaluated on the way noted in `notes`.
async function decide(
  core: OperationCore,
  subject: GateSubject,
  name: string,
  definition: OperationDefinition,
  typeDefinition: Definition | undefined,
  scope: GateScope,
  loaded: LoadedPolicy | undefined,
  notes: DecisionNotes | undefined,
): Promise<GateDecision | GateRefusal> {
  let { base } = definition;
  let { trace } = scope;
  let refuse = (refusal: GateTraceRefusal): typeof GATE_REFUSED => {
    trace?.refused(refusal);
    notes?.refused(refusal);
    return GATE_REFUSED;
  };
  // An operation kept out of every policy's reach. This and the two checks
  // for authorization infrastructure below refuse before any rule is matched,
  // so a grant for it that a compiled policy holds is never consulted,
  // however that grant came to be there.
  if (definition.nonGrantable) {
    return refuse('non-grantable');
  }
  // A query is planned and run on the search engine rather than against one
  // target, so nothing here can grant one. Its grants are judged by the search
  // that runs it, which composes their filters into the query
  // (`policyQueryScope`). The search also refuses one a type up the target's
  // chain declares `nonGrantable` where the target's own type redeclares it
  // without the flag, so a trace records that query as kept out of reach.
  // Only a traced decision asks, since the refusal is the same either way.
  if (base === 'query') {
    if (trace) {
      return refuse(
        (await queryKeptOutOfReach(core, scope, subject, name, typeDefinition))
          ? 'non-grantable'
          : 'query-lane',
      );
    }
    return refuse('query-lane');
  }
  // An explain and a validate are granted nowhere: an explain answers what a
  // refusal withholds, and a validate reads a policy card, or the one the
  // realm's pointer names. So each is refused here even where its declaration
  // left the flag off.
  if (base === 'explain' || base === 'validate') {
    return refuse('non-grantable');
  }
  if (isRealmPathOperation(base)) {
    return await decidePath(core, subject, name, base, scope, loaded, notes);
  }
  if (subject.kind === 'unmatched' || !core.policy) {
    return refuse('unmatchable-target');
  }
  // A type is only what a create mints from. Every other behavior runs
  // against a stored target, and is judged by it or not at all.
  if (subject.kind === 'type' && base !== 'create') {
    return refuse('unmatchable-target');
  }
  // The gate grants a file two behaviors: the read of its stored bytes, and
  // the update that replaces them. What a file def carries besides — its
  // metadata `read`, an `appendLine` — is granted on nothing. A file is
  // created or removed only by a caller the realm ACL allows, since no
  // operation a file def carries does either.
  if (subject.kind === 'file' && base !== 'readSource' && base !== 'update') {
    return refuse('unmatchable-target');
  }
  // The realm's config card and the card its policy key names together
  // decide every grant, so no grant reaches either, whatever their types
  // declare: not a write, not a read, and not a read of their stored bytes,
  // which a stored path names by the card's `.json`. This rule follows the
  // cards' identities rather than their types because the gate judges a
  // card's type by its index row, which can lag the stored bytes. A card a
  // realm writer has just rewritten as a policy card reads as its old type
  // here until its index pass lands, and only the write lock judges it by its
  // bytes.
  //
  // A create is held to it at the card it lands on as well as at its anchor,
  // since a creation path can name either card. That the path is taken would
  // refuse it later anyway, but no grant reaching these cards is this rule's
  // to say, not a consequence of what happens to be stored.
  let target = targetPathOf(core, subject, base);
  let identities = [
    ...(subject.kind === 'type' ? [] : [subject.url]),
    ...(base === 'create' && target?.kind === 'file'
      ? [pathsFor(core).fileURL(target.path)]
      : []),
  ];
  for (let url of identities) {
    if (
      namesRealmConfigCard(core, url) ||
      (await namesPolicyCard(core.policy, url))
    ) {
      return refuse('authorization-infrastructure');
    }
  }
  // The policy loads before anything about the target is read, so a target's
  // path is matched against the grants first (ADR 038 §1.3). A path doesn't
  // change while a write waits for its lock, so nothing read later can change
  // this answer.
  let { policy } = loaded ?? (await loadPolicy(core));
  if (!policy) {
    return refuse('no-grant');
  }
  // A target no grant naming the operation covers is refused here, with no
  // row or byte read, so a request outside every grant's paths costs nothing
  // and its timing doesn't tell whether the target is there. An explain reads
  // on anyway: it reports which rules match the target's type, and the
  // matching below refuses it the same way.
  if (!trace?.explains) {
    let named = grantsNaming(policy, name);
    if (named.length === 0) {
      return refuse('no-grant');
    }
    if (!named.some((entry) => grantCoversPath(entry, target))) {
      return refuse('outside-paths');
    }
  }
  // No grant reaches a path the realm ignores, whatever its paths say. A
  // stored target there has no index row either, but a create into an ignored
  // directory would otherwise be admitted.
  if (target && (await ignoresTarget(core, target))) {
    return refuse('unmatchable-target');
  }
  // Every other behavior is matched on its card's index row. A stored-bytes
  // read, and a file's update, are typed from the bytes stored at the path
  // instead, which costs a file read and a definition lookup.
  let rowMatched: MatchedSubject | undefined;
  if (base !== 'readSource' && subject.kind !== 'file') {
    let indexed = await indexedSubject(scope, subject);
    if (
      !indexed &&
      base === 'read' &&
      subject.kind === 'card' &&
      scope.erroredCardsByKnownType
    ) {
      indexed = await erroredCardSubject(core, scope, subject.url);
    }
    if (!indexed) {
      return refuse('unmatchable-target');
    }
    if (indexed.kind === GATE_MISSING.kind) {
      return GATE_MISSING;
    }
    rowMatched = indexed;
  }
  let matchOn =
    rowMatched ??
    (subject.kind === 'type'
      ? undefined
      : await storedBytesSubject(core, subject.url));
  if (!matchOn) {
    return refuse('unmatchable-target');
  }
  // A file's update replaces the bytes of a file, so it is matched only where
  // the path holds one. A card's stored document is updated as the card, by
  // the card's own `update`, whose grants are matched on the card's type and
  // whose write the lock judges again from its bytes.
  if (subject.kind === 'file' && base === 'update' && matchOn.kind !== 'file') {
    return refuse('unmatchable-target');
  }
  let { types } = matchOn;
  notes?.typed(types[0]);
  let matched = await matchingGrants(
    policy,
    types,
    name,
    core.policy,
    notes ? notes.alongside(trace) : trace,
  );
  // A grant applies only where its paths and its rule's cover the target, as
  // its rule's type must cover the target's type.
  let typeMatched = matched.length;
  matched = matched.filter((entry) => {
    let covers = grantCoversPath(entry, target);
    if (!covers) {
      trace?.outsidePaths(entry.grant);
    }
    return covers;
  });
  if (typeMatched > 0 && matched.length === 0) {
    return refuse('outside-paths');
  }
  // A card known only by the types its error row records has no definition to
  // read its stored document through, so nothing a predicate reads can be
  // judged: only a grant with no `where` admits it.
  if (matchOn.kind === 'card' && matchOn.errorRowTypes) {
    matched = matched.filter(({ grant }) => !grant.where);
  }
  // A caller who isn't signed in is admitted only by a grant whose `where`
  // names them, and only by one whose blocklist and rate limit let their
  // address in. Every other grant was written for signed-in callers, and
  // admitting anyone at all through one would widen it past what its author
  // wrote.
  if (scope.caller.kind === 'anonymous') {
    // Those with budget left come first, so a spent grant admits only what
    // none of them does.
    let { withBudget, spent } = scope.anonymousRequest.admitting(
      matched.filter(({ grant }) => opensToAnonymous(grant)),
      ({ grant }) => grant,
    );
    matched = [...withBudget, ...spent];
    // An operation whose program, template or output reads `actor()` is
    // refused to such a caller before it runs, so a grant that opens it to
    // one admits nobody. The definition is the one the target's own type
    // resolves, which may be a subtype's redeclaration of what a grant on its
    // parent opened.
    if (matched.length > 0 && definition.readsActor) {
      return refuse('reads-actor');
    }
    // Such a caller's write is made as the user its grant names, so a grant
    // whose acting user doesn't resolve to one who may write the realm admits
    // nothing. One that reads the target is settled once the target is,
    // under the write lock.
    if (isWrite(base)) {
      matched = await withActingUsers(scope, matched);
    }
  }
  if (matched.length === 0) {
    return refuse('no-grant');
  }
  // Once a grant would admit the invocation, and not before, so an
  // invocation that nothing grants pays no definition reads for a refusal it
  // was getting anyway. The chain starts at the target's own type, which is
  // left out only when its entry was read: the name then resolved against
  // that entry, whose flag was read above. An entry that could not be read
  // left the name to the built-in, which carries no flag, so that type is
  // asked again with the rest.
  //
  // A definition-free name is never asked. No declaration can take one, so no
  // type in any chain can flag it, and asking would read a definition for
  // every type in a stored-bytes read's chain to find a flag that cannot be
  // there — on the read the realm serves most.
  //
  // A card known by its error row's chain is matched there because its own
  // type, the chain's first, no longer loads, so that type is left out too
  // and only the types it descends from are asked, so a parent the same write
  // removed still counts as one that might hold the flag. A class a module
  // write removed declares nothing. A module that fails to compile leaves its flag
  // unread, which is the price of this: such a card is read only by the
  // indexing errors report, which shows a writer the policy lets read its type
  // nothing but why it failed to index.
  let ownTypeLeftOut =
    typeDefinition !== undefined ||
    (matchOn.kind === 'card' && matchOn.errorRowTypes === true);
  if (
    !isDefinitionFreeBaseOperation(name) &&
    (await nonGrantableInChain(core, types, name, ownTypeLeftOut ? 1 : 0))
  ) {
    return refuse('non-grantable');
  }
  if (await reachesPolicyCard(core, core.policy, types, definition)) {
    return refuse('authorization-infrastructure');
  }
  // A run acts as its automation's payer, who is a direct writer, so only a
  // direct writer may change the script a switched-on automation runs (ADR
  // 028 §1.2). It is asked only once a grant would admit the update, so an
  // update no grant reaches reads no automation.
  if (
    subject.kind === 'file' &&
    base === 'update' &&
    (await core.policy.namesAutomationScript?.(subject.url))
  ) {
    return refuse('automation-script');
  }
  // A write to a stored card was matched on its row, and the write lock
  // judges the card again from its bytes.
  let lockCheck: { stored: StoredCardCheck } | undefined =
    isWrite(base) && matchOn.kind === 'card' && types[0]
      ? {
          stored: {
            matchedType: types[0],
            changesCard: !mintsDeclaredType(definition),
          },
        }
      : undefined;
  // A create against a type is judged by the card it would mint, which has no
  // index row until it is written, so a grant judged against the snapshot
  // never admits one. Left out here, so a capability check, which stops at
  // this decision, answers what the lock would.
  if (subject.kind === 'type') {
    matched = matched.filter(({ grant }) => !grant.where?.snapshot);
    if (matched.length === 0) {
      return refuse('no-grant');
    }
  }
  let matchedOn: MatchedOn = { base, targetType: types[0] };
  let unconditional = matched.find(({ grant }) => !grant.where);
  if (unconditional) {
    await admittedAs(scope, unconditional);
    return { kind: 'granted', grant: unconditional, matchedOn, ...lockCheck };
  }
  // A write's predicate is judged under the write lock against the card the
  // write changes, and a file's update changes no card: its bytes are not
  // fields a predicate reads. So only a grant with no `where` admits one.
  if (isWrite(base) && matchOn.kind === 'file') {
    return refuse('unmatchable-target');
  }
  if (isWrite(base)) {
    return {
      kind: 'pending',
      grants: matched,
      typeDefinition,
      matchedOn,
      ...lockCheck,
    };
  }
  // A read has one state to judge, and nothing to wait for, so its predicate
  // is evaluated here, against the target as it is stored now, or, for one
  // judged against the snapshot, as its index row holds it now.
  let stored = await readSubject(core, matchOn, typeDefinition, scope);
  if (!stored) {
    notes?.refused('unmatchable-target');
    return GATE_REFUSED;
  }
  let admission = await firstHolding(
    core,
    matched,
    stored,
    scope,
    'gate',
    notes,
  );
  return 'grant' in admission
    ? { kind: 'granted', grant: admission }
    : admission;
}

// The gate's decision on a history operation, which reads a path rather than
// a card or a file. It is matched on `RealmPath` alone, with no index row and
// no bytes read: the path is all it needs, and a path may hold nothing now.
// A grant's `where` reads nothing of the target, which the compile ensures,
// so a condition is judged against the caller and the realm's settings.
// Nothing here is a write, so nothing is left to a lock. A caller who isn't
// signed in is never admitted: no grant opens a history operation to one.
async function decidePath(
  core: OperationCore,
  subject: GateSubject,
  name: string,
  base: BaseOperation,
  scope: GateScope,
  loaded: LoadedPolicy | undefined,
  notes: DecisionNotes | undefined,
): Promise<GateDecision | GateRefusal> {
  let { trace } = scope;
  let refuse = (refusal: GateTraceRefusal): typeof GATE_REFUSED => {
    trace?.refused(refusal);
    notes?.refused(refusal);
    return GATE_REFUSED;
  };
  if (
    subject.kind !== 'path' ||
    !core.policy ||
    scope.caller.kind === 'anonymous'
  ) {
    return refuse('unmatchable-target');
  }
  let target = targetPathOf(core, subject, base);
  if (!target) {
    return refuse('unmatchable-target');
  }
  // No grant reaches the realm's config card or the card its policy key
  // names, as `decide` holds for every other operation, so neither's history
  // is opened by a grant whose paths cover it.
  if (
    target.kind === 'file' &&
    (namesRealmConfigCard(core, subject.url) ||
      (await namesPolicyCard(core.policy, subject.url)))
  ) {
    return refuse('authorization-infrastructure');
  }
  let { policy } = loaded ?? (await loadPolicy(core));
  if (!policy) {
    return refuse('no-grant');
  }
  let named = grantsNaming(policy, name);
  if (named.length === 0) {
    return refuse('no-grant');
  }
  if (!named.some((entry) => grantCoversPath(entry, target))) {
    return refuse('outside-paths');
  }
  // Nor a path the realm ignores, whatever a grant's paths say.
  if (await ignoresTarget(core, target)) {
    return refuse('unmatchable-target');
  }
  let types = await realmPathTypeKeys(core.policy);
  notes?.typed(types[0]);
  let matched = await matchingGrants(
    policy,
    types,
    name,
    core.policy,
    notes ? notes.alongside(trace) : trace,
  );
  let typeMatched = matched.length;
  matched = matched.filter((entry) => {
    let covers = grantCoversPath(entry, target);
    if (!covers) {
      trace?.outsidePaths(entry.grant);
    }
    return covers;
  });
  if (typeMatched > 0 && matched.length === 0) {
    return refuse('outside-paths');
  }
  if (matched.length === 0) {
    return refuse('no-grant');
  }
  let matchedOn: MatchedOn = { base, targetType: types[0] };
  let unconditional = matched.find(({ grant }) => !grant.where);
  if (unconditional) {
    return { kind: 'granted', grant: unconditional, matchedOn };
  }
  let admission = await firstHolding(
    core,
    matched,
    { input: undefined, instance: { id: subject.url.href } },
    scope,
    'gate',
    notes,
  );
  return 'grant' in admission
    ? { kind: 'granted', grant: admission, matchedOn }
    : admission;
}

// The keys a history grant is matched on: `RealmPath`'s, as the index would
// record them, and the one the policy compile keys its rules by. `RealmPath`
// is no card, so no adoption chain records them. The gate, the granted-paths
// listing and the capability check all match on these, so they agree.
export async function realmPathTypeKeys(
  access: OperationPolicyAccess,
): Promise<string[]> {
  let types = await access.typeKeys(realmPathRef);
  return types.includes(realmPathTypeKey)
    ? types
    : [realmPathTypeKey, ...types];
}

// Whether `ref` is `RealmPath` itself, judged by the key of the ref as it
// resolves, as the policy compile judges a rule's type. A type of that name
// in some other module is not.
export async function isRealmPathRef(
  access: OperationPolicyAccess,
  ref: ResolvedCodeRef,
): Promise<boolean> {
  let [key] = await access.typeKeys(ref);
  return (await realmPathTypeKeys(access)).includes(key);
}

// What a decision left to the write lock was matched on, so the lock's record
// names it as the gate's did.
export interface MatchedOn {
  base: BaseOperation;
  targetType: string | undefined;
}

// What the gate did on the way to one decision, for its decision record. Kept
// apart from `GateTrace`, which an explain and a capability check read back,
// so recording a decision changes nothing either of those reports.
class DecisionNotes {
  refusal: GateTraceRefusal | 'stored-card-refused' | undefined;
  targetType: string | undefined;
  rules: string[] = [];
  grants: string[] = [];
  predicates = 0;
  predicateMs = 0;
  tier: PolicyDecisionEvent['tier'] = 'none';

  refused(refusal: GateTraceRefusal) {
    this.refusal ??= refusal;
  }

  // The write lock found the card gone, stored as a type other than the one
  // the grants were matched on, or stored as a policy card.
  storedCardRefused() {
    this.refusal ??= 'stored-card-refused';
  }

  typed(type: string | undefined) {
    this.targetType ??= type;
  }

  policyRuleMatched(
    policyRule: CompiledPolicyRule,
    grants: CompiledOperationGrant[],
  ) {
    this.rules.push(policyRule.path);
    for (let grant of grants) {
      this.grants.push(grant.path);
    }
  }

  evaluated(where: CompiledPolicyPredicate, ms: number) {
    this.predicates++;
    this.predicateMs += ms;
    this.tier =
      where.snapshot || this.tier === 'snapshot' ? 'snapshot' : 'stored';
  }

  // These notes and `trace` both hearing which rules matched.
  alongside(trace: GateTrace | undefined): PolicyRuleMatchRecorder {
    return trace
      ? {
          policyRuleMatched: (policyRule, grants) => {
            trace.policyRuleMatched(policyRule, grants);
            this.policyRuleMatched(policyRule, grants);
          },
        }
      : this;
  }
}

// What hears which rules `matchingGrants` matched.
type PolicyRuleMatchRecorder = Pick<GateTrace, 'policyRuleMatched'>;

// Notes for a decision this scope records, or undefined for one it does not:
// a capability check's, which decides nothing and is counted on its own line.
function decisionNotes(scope: GateScope): DecisionNotes | undefined {
  return scope.advisory ? undefined : new DecisionNotes();
}

// Emit the record of one decision: the gate's, or the write lock's for a write
// the gate left to it.
function recordDecision(
  core: OperationCore,
  scope: GateScope,
  name: string,
  // Null where the operation had not resolved when the decision was made.
  base: BaseOperation | null,
  notes: DecisionNotes,
  started: number,
  how: {
    decidedAt: 'gate' | 'lock';
    decision?: GateDecision | GateRefusal | Admission;
    failed?: unknown;
  },
): void {
  recordSafely('policy-decision', () => {
    let decision = how.decision;
    let outcome: PolicyDecisionEvent['outcome'];
    let reason: PolicyDecisionReason;
    let admitted: MatchedGrant | undefined;
    if (how.failed !== undefined || !decision) {
      outcome = 'error';
      reason = isPolicyUnavailable(how.failed)
        ? 'policy-unavailable'
        : 'gate-failed';
    } else if ('grant' in decision && !('kind' in decision)) {
      // An admission under the lock.
      outcome = 'allow';
      reason = 'granted';
      admitted = decision;
    } else if (
      decision.kind === 'pending' ||
      (decision.kind === 'granted' && leavesToLock(decision))
    ) {
      outcome = 'pending';
      reason = 'pending';
    } else if (decision.kind === 'granted') {
      outcome = 'allow';
      reason = 'granted';
      admitted = decision.grant;
    } else if (decision.kind === GATE_MISSING.kind) {
      outcome = 'deny';
      reason = 'target-missing';
    } else if (decision.kind === GATE_FAULTED.kind) {
      outcome = 'error';
      reason = 'predicate-threw';
    } else if (decision.kind === GATE_REFUSED.kind) {
      outcome = 'deny';
      reason = notes.refusal ?? 'predicate';
    } else {
      // A caller the ACL allowed, which records nothing.
      return;
    }
    let caller = scope.caller;
    emitPolicyDecision({
      kind: 'policy-decision',
      realmURL: core.realmURL,
      actor: caller.kind === 'user' ? caller.actor : null,
      operation: name,
      base,
      targetType: notes.targetType ?? null,
      transport: scope.route.transport,
      route: scope.route.route,
      coarseDeclined: scope.coarseDeclined === 'all' ? 'all' : 'writes',
      decidedAt: how.decidedAt,
      outcome,
      reason,
      rule: admitted?.policyRule.path ?? null,
      grant: admitted?.grant.path ?? null,
      rules: notes.rules.join(','),
      grants: notes.grants.join(','),
      tier: notes.tier,
      predicates: notes.predicates,
      predicateMs: Math.round(notes.predicateMs * 100) / 100,
      evaluationMs: elapsedMs(started),
      // An explain carries a trace and is not advisory. A capability check
      // carries one too, and records nothing.
      hypothetical: scope.trace !== undefined,
    });
  });
}

function isPolicyUnavailable(e: unknown): boolean {
  if (!(e instanceof OperationFailure)) {
    return false;
  }
  let unavailable = policyUnavailable().error;
  return (
    e.error.status === unavailable.status && e.error.title === unavailable.title
  );
}

// Record a policy the realm could not load, where a caller's resolution loads
// it before the gate is reached (see `resolveGatedOperation`), so a policy
// that did not compile is counted for every caller it refuses.
export function recordPolicyLoadFailure(
  core: OperationCore,
  scope: GateScope,
  name: string,
  started: number,
  failure: unknown,
): void {
  let notes = decisionNotes(scope);
  if (!notes) {
    return;
  }
  recordDecision(core, scope, name, null, notes, started, {
    decidedAt: 'gate',
    failed: failure,
  });
}

// What the gate matches rules against, and what a predicate reads if one has
// to be evaluated.
type MatchedSubject =
  // A card, matched on its adoption chain. A stored-bytes read of a card's
  // document carries the document and its type's definition too, read from
  // the bytes it serves, so a predicate judges those bytes and nothing read
  // apart from them.
  //
  // A card that failed to index, read under `erroredCardsByKnownType`, may be
  // matched on the types its error row records (`errorRowTypes`), where the
  // type its document names no longer resolves (see `erroredCardSubject`).
  | {
      kind: 'card';
      url: URL;
      types: string[];
      source?: { resource: CardResource; definition: Definition };
      errorRowTypes?: true;
    }
  // A stored file's chain is its `FileDef` subclass and every type that class
  // descends from, so a rule naming `FileDef` covers any data file while a
  // rule naming `PdfDef` covers only a `.pdf`.
  | { kind: 'file'; url: URL; types: string[] }
  | { kind: 'type'; types: string[] };

// The target every behavior but a stored-bytes read is matched on: a card by
// the adoption chain its index row records, or the type a create mints from.
// A card with no row at all is its own answer.
async function indexedSubject(
  scope: GateScope,
  subject: Exclude<GateSubject, { kind: 'unmatched' }>,
): Promise<MatchedSubject | typeof GATE_MISSING | undefined> {
  if (subject.kind === 'type') {
    return subject;
  }
  if (subject.kind !== 'card') {
    return undefined;
  }
  let types = await cardAdoptionChain(scope, subject.url);
  if (!Array.isArray(types)) {
    return types;
  }
  return { kind: 'card', url: subject.url, types };
}

// Whether a type in the chain of the card or type a query is invoked on
// declares the query `nonGrantable`. A subclass that redeclares the name
// without the flag does not make grantable what the type it extends kept out
// of a policy's reach, on the search engine as anywhere. The chain starts at
// the target's own type, which is left out where its entry was read, as the
// gate's own check leaves it out: its declaration was judged from that entry.
async function queryKeptOutOfReach(
  core: OperationCore,
  scope: GateScope,
  subject: GateSubject,
  name: string,
  typeDefinition: Definition | undefined,
): Promise<boolean> {
  if (subject.kind === 'unmatched') {
    return false;
  }
  let indexed = await indexedSubject(scope, subject);
  if (!indexed || indexed.kind === GATE_MISSING.kind) {
    return false;
  }
  return await nonGrantableInChain(
    core,
    indexed.types,
    name,
    typeDefinition ? 1 : 0,
  );
}

// What the bytes a stored-bytes read will serve are, judged from those bytes.
//
// The index cannot answer it. A card's document reaches disk before its index
// row does, so a row can be missing for a card that exists, or still describe
// the document a write just replaced. Judging the row would let a grant on
// `FileDef` serve a card nobody has indexed yet, and a grant on a card's old
// type serve the document that replaced it.
//
// So the path is judged the way the executor will read it: the local path it
// canonicalizes to, and the bytes stored there. A `.json` whose document is a
// card — the same test the indexer applies — is that card's source, matched on
// the type the document names. A card whose type does not resolve is still a
// card, so it is matched by nothing rather than read as a data file. Every
// other stored file is typed by its extension, and an extension no def is
// written for, a `.css` or a `.yml`, resolves to `FileDef` itself.
//
// Module source is typed by its extension too, as `TsFileDef` or `GtsFileDef`,
// and matched on the part of its chain that is code, which stops short of
// `FileDef`. A rule on `FileDef` is written for the realm's data files, and a
// module is what renders them, so only a rule naming a code type reaches one.
//
// A path with nothing stored at it is matched by nothing either, rather than
// being typed by its name and left for the read to report missing. Otherwise a
// grant on `FileDef` would answer "not found" for an empty path and "not
// permitted" for a card's, which says which cards exist.
//
// A path the realm ignores is matched by nothing too: anything in a `.git` or
// `node_modules` directory at any depth, a partial write, and whatever the
// `.gitignore` at the realm's root names. The realm never indexes or lists such a path, so
// no grant reaches its bytes, and it is refused as an empty path is. A caller
// the realm ACL lets read still reads it, since that read never reaches the
// gate. The `.gitignore` is a data file like any other, so a grant on `FileDef`
// serves it unless its own patterns name it.
//
// The bytes judged here and the bytes the executor serves are two reads of
// one path, so a write landing between them is served under this judgment —
// the same window a read's predicate has between being evaluated and the
// document being assembled.
async function storedBytesSubject(
  core: OperationCore,
  url: URL,
): Promise<MatchedSubject | undefined> {
  let localPath: LocalPath;
  try {
    localPath = localPathFor(core, url);
  } catch {
    return undefined;
  }
  let fileURL = pathsFor(core).fileURL(localPath);
  let codeRef = policyFileDefCodeRef(localPath);
  if (await core.isIgnored(fileURL)) {
    return undefined;
  }
  noteTargetRead(core);
  if (extensionOfName(localPath) === '.json') {
    let content = await core.readFileAsText(localPath);
    if (content === undefined) {
      return undefined;
    }
    let resource = cardResourceIn(content);
    if (resource) {
      return await cardSourceSubject(core, fileURL, resource);
    }
  } else if (!(await core.openStoredFile(localPath))) {
    // Opened only to learn that it is there. Its content is not touched, and
    // an adapter opens no stream until it is.
    return undefined;
  }
  let types = await fileAdoptionChain(core, codeRef, fileURL);
  if (types && isModuleSource(localPath)) {
    types = await codeTypes(core, types, fileURL);
  }
  return types?.length ? { kind: 'file', url: fileURL, types } : undefined;
}

// The part of a module's chain that is code: its own type and every type
// before `FileDef`.
async function codeTypes(
  core: OperationCore,
  types: string[],
  relativeTo: URL,
): Promise<string[] | undefined> {
  let fileDefKey = await fileDefKeyFor(core, relativeTo);
  let end = fileDefKey ? types.indexOf(fileDefKey) : -1;
  return end > 0 ? types.slice(0, end) : undefined;
}

// A type's chain as the gate matches a module of that type on: its code types
// only, where the type is module source (`TsFileDef`, or a type that descends
// from it, as `GtsFileDef` does), and the whole chain otherwise. So an answer
// about a module type, such as `grantedPaths`, matches the rules the gate
// matches a module's bytes on, and a rule on `FileDef` reaches no module there
// either. Undefined where a file type's chain can't be read that far, which
// matches nothing, as the gate matches nothing then.
export async function moduleChainAsGated(
  core: OperationCore,
  types: string[],
  relativeTo: URL,
): Promise<string[] | undefined> {
  let fileDefKey = await fileDefKeyFor(core, relativeTo);
  if (fileDefKey === undefined || !types.includes(fileDefKey)) {
    // Not a file type, so not module source.
    return types;
  }
  let tsFileDefKey = await typeKeyFor(
    core,
    FILEDEF_CODE_REF_BY_EXTENSION['.ts'],
    relativeTo,
  );
  if (tsFileDefKey === undefined) {
    return undefined;
  }
  return types.includes(tsFileDefKey)
    ? await codeTypes(core, types, relativeTo)
    : types;
}

// The key of a base type, such as `FileDef`, is the same for every module a
// realm serves, so it is read from the definition cache once per core. A
// lookup that finds nothing is not kept, and the next read asks again.
const baseTypeKeys = new WeakMap<OperationCore, Map<ResolvedCodeRef, string>>();

async function typeKeyFor(
  core: OperationCore,
  codeRef: ResolvedCodeRef,
  relativeTo: URL,
): Promise<string | undefined> {
  let keys = baseTypeKeys.get(core);
  if (!keys) {
    keys = new Map();
    baseTypeKeys.set(core, keys);
  }
  let key = keys.get(codeRef);
  if (key === undefined) {
    key = (await fileAdoptionChain(core, codeRef, relativeTo))?.[0];
    if (key !== undefined) {
      keys.set(codeRef, key);
    }
  }
  return key;
}

export async function fileDefKeyFor(
  core: OperationCore,
  relativeTo: URL,
): Promise<string | undefined> {
  return await typeKeyFor(core, baseFileRef, relativeTo);
}

// A card's stored document, matched on the type the document itself names.
// The definition comes from the same entry as the chain, so a predicate is
// projected through the type the grant was matched on.
async function cardSourceSubject(
  core: OperationCore,
  fileURL: URL,
  resource: CardResource,
): Promise<MatchedSubject | undefined> {
  let id = new URL(fileURL.href.slice(0, -'.json'.length));
  let adoptsFrom = resource.meta?.adoptsFrom;
  let type = adoptsFrom ? core.resolveCodeRef(adoptsFrom, id) : undefined;
  if (!type) {
    return undefined;
  }
  policyGateStats(core).definitionLookups++;
  let entry = await unresolvableAsUndefined(() =>
    core.definitionLookup.lookupDefinitionEntry(type),
  );
  return entry
    ? {
        kind: 'card',
        url: id,
        types: entry.types,
        source: { resource, definition: entry.definition },
      }
    : undefined;
}

// The adoption chain of the `FileDef` a stored file's extension names, read
// from the definition cache the way a create's type chain is.
async function fileAdoptionChain(
  core: OperationCore,
  codeRef: ResolvedCodeRef,
  relativeTo: URL,
): Promise<string[] | undefined> {
  let resolved = core.resolveCodeRef(codeRef, relativeTo);
  if (!resolved) {
    return undefined;
  }
  policyGateStats(core).definitionLookups++;
  return (
    await unresolvableAsUndefined(() =>
      core.definitionLookup.lookupDefinitionEntry(resolved),
    )
  )?.types;
}

// What a read's predicate is evaluated against.
//
// A card is read as its stored source, the same projection a mutation program
// sees, and its snapshot lays the index row the gate matched it on under that
// source. A data file has no document to interrogate at all: a predicate on
// one reads the path it names through `instance()` and the caller through
// `actor()`, and anything else it reaches for finds nothing and so does not
// hold. It has no snapshot either.
async function readSubject(
  core: OperationCore,
  matched: MatchedSubject,
  typeDefinition: Definition | undefined,
  scope: GateScope,
): Promise<PredicateSubject | undefined> {
  if (matched.kind === 'file') {
    return { input: undefined, instance: { id: matched.url.href } };
  }
  if (matched.kind !== 'card') {
    return undefined;
  }
  let row = () => scope.peekInstance(matched.url);
  if (matched.source) {
    return await storedSubject(
      core,
      matched.url,
      matched.source.definition,
      matched.source.resource,
      row,
    );
  }
  let content = await core.readFileAsText(
    `${localPathFor(core, matched.url)}.json` as LocalPath,
  );
  let resource = content === undefined ? undefined : cardResourceIn(content);
  return resource
    ? await storedSubject(core, matched.url, typeDefinition, resource, row)
    : undefined;
}

// A write a grant admitted that the write lock still has to decide, and what
// deciding it reads: a write whose grants rest on predicates, or a write to a
// stored card, whose type the lock judges again (see `StoredCardCheck`).
export interface PendingWrite {
  target: OperationTarget;
  // The name the operation was invoked under, which a refusal names.
  name: string;
  decision: PendingDecision | LockedGrant;
  // The write's own scope, which says who the caller is.
  scope: OperationScope;
}

// A grant that admitted a write to a stored card outright, whose card the
// write lock still judges.
export type LockedGrant = GrantedDecision & { stored: StoredCardCheck };

// What the gate's decision about invoking `name` on `target` leaves the write
// lock to decide, or undefined where it leaves nothing. It leaves nothing for
// a read, for a write the realm ACL allowed, and for a create against a type
// that a grant admitted outright, which has no stored card to judge.
export function pendingWriteFor(
  target: OperationTarget,
  name: string,
  decision: GateDecision,
  scope: OperationScope,
): PendingWrite | undefined {
  return leavesToLock(decision) ? { target, name, decision, scope } : undefined;
}

// Whether a decision leaves anything for the write lock to decide.
export function leavesToLock(
  decision: GateDecision,
): decision is PendingDecision | LockedGrant {
  return (
    decision.kind === 'pending' ||
    (decision.kind === 'granted' && decision.stored !== undefined)
  );
}

// Decide a write a grant admitted, under the write lock it holds.
//
// The gate judged the write outside the lock, and between the gate matching a
// write's grants and the write taking its lock, another writer can change the
// card the write changes: its type, or the very field a predicate reads. So
// whatever takes the lock hands in the card the write is judged by, as it
// holds it where the write stages, and the write is judged against that
// rather than against anything read before the lock. A write to a stored card
// is judged first by the type its bytes name (see `StoredCardCheck`), whether
// a grant admitted it outright or on a predicate. Then a write whose grants
// rest on predicates has them evaluated.
//
// Only those run again. The grants, and the compiled predicates on them, were
// matched at the gate from the policy it loaded, and they travel here on the
// decision, so nothing loads the policy a second time.
//
// What a predicate judges is the target the grants were matched on. A write to
// a card judges the card it changes. That includes a named create anchored on
// a card: the grants were matched on the card's type, and its predicates read
// that card's fields. A create against a type has nothing stored to judge, so
// its predicates read the card it would mint, as its template or its resource
// leaves it, which is what it writes. The payload it was sent is not: a
// template writes the fields it fills, not the members the caller named.
//
// Refuses by throwing the gate's refusal, so a write refused here is refused
// in the same words as one refused at the gate, and a predicate that throws
// here is the same fault it is there.
export async function dischargePendingDecision(
  core: OperationCore,
  pending: PendingWrite,
  // The card the write is judged by: its target as the lock holds it, or, for
  // a create against a type, the card it would mint. Undefined where there is
  // no such card.
  judged: AdmissionSubject | undefined,
): Promise<void> {
  if (pending.decision.kind === 'pending') {
    policyGateStats(core).pendingDischarges++;
  }
  let { scope } = pending;
  let notes = decisionNotes(scope);
  let started = performance.now();
  let admission: Admission;
  try {
    admission = await admits(core, pending, judged, 'lock', notes);
  } catch (e: unknown) {
    if (notes) {
      recordLockDecision(core, pending, notes, started, { failed: e });
    }
    // A refusal the lock's reads raise names the type the stored bytes adopt,
    // which a caller the ACL declined may not learn, so such a caller is told
    // it as not permitted.
    throw scope.coarseDeclined === 'all' && isOperationFailure(e)
      ? notPermitted(pending.target, pending.name)
      : e;
  }
  if (notes) {
    recordLockDecision(core, pending, notes, started, { decision: admission });
  }
  if (!('grant' in admission)) {
    throw gateRefusal(core, admission, pending.target, pending.name);
  }
}

// The grants among `matched` whose acting user may resolve to one who may
// write the realm: every one whose `actingUser` reads the target, which is
// settled under the write lock, and every other one whose `actingUser`
// resolves now.
async function withActingUsers(
  scope: GateScope,
  matched: MatchedGrant[],
): Promise<MatchedGrant[]> {
  let resolved = await Promise.all(
    matched.map(async ({ grant }) =>
      grant.anonymous?.actingUser?.readsInstance
        ? true
        : 'user' in (await scope.anonymousRequest.actingUser(grant, undefined)),
    ),
  );
  return matched.filter((_candidate, index) => resolved[index]);
}

// Records the grant that admitted an invocation by a caller who isn't signed
// in, and for a write, the user it is made as.
async function admittedAs(
  scope: GateScope,
  { grant }: MatchedGrant,
  instance?: Record<string, unknown>,
): Promise<void> {
  if (scope.caller.kind === 'anonymous') {
    await scope.anonymousRequest.admittedThrough(grant, instance);
  }
}

// Whether an acting user that reads the target resolves, for a write by a
// caller who isn't signed in to `subject`. Every other grant was settled
// before the lock.
async function actingUserHolds(
  scope: GateScope,
  { grant }: MatchedGrant,
  subject: PredicateSubject,
): Promise<boolean> {
  if (
    scope.caller.kind !== 'anonymous' ||
    !grant.anonymous?.actingUser?.readsInstance
  ) {
    return true;
  }
  return (
    'user' in (await scope.anonymousRequest.actingUser(grant, subject.instance))
  );
}

// How a realm's core settles a grant's `actingUser`: evaluated against the
// governed realm's settings, the policy card's fields and the target, and the
// value judged by the realm's own check.
export function actingUserResolver(core: OperationCore): ActingUserResolver {
  return async (grant, instance): Promise<ActingUserResolution> => {
    let expression = grant.anonymous?.actingUser;
    let check = core.policy?.checkActingUser;
    if (!expression || !check) {
      return { failure: 'expression-failed' };
    }
    let policy = await core.policy?.compiledPolicy();
    return await settleActingUser(
      expression,
      {
        realmConfig: await core.realmConfig(),
        policy: policy?.fields ?? {},
        ...(instance ? { instance } : {}),
      },
      (user) => check(user),
    );
  };
}

// The write lock's decision record, naming what the gate matched the write on.
function recordLockDecision(
  core: OperationCore,
  { name, decision, scope }: PendingWrite,
  notes: DecisionNotes,
  started: number,
  how: { decision?: Admission; failed?: unknown },
): void {
  recordSafely('policy-decision', () => {
    let matchedOn = decision.matchedOn;
    notes.typed(matchedOn?.targetType ?? decision.stored?.matchedType);
    if (decision.kind === 'pending') {
      for (let { grant } of decision.grants) {
        notes.grants.push(grant.path);
      }
      notes.rules = [
        ...new Set(decision.grants.map(({ policyRule }) => policyRule.path)),
      ];
    } else {
      notes.rules = [decision.grant.policyRule.path];
      notes.grants = [decision.grant.grant.path];
    }
    recordDecision(core, scope, name, matchedOn?.base ?? null, notes, started, {
      decidedAt: 'lock',
      ...how,
    });
  });
}

// The refusal `dischargePendingDecision` would throw for a pending write
// judged against `judged`, or undefined where it would admit the write. This
// never admits anything and counts no discharge: it is for a caller that has
// to know how the lock would decide a write that is not being decided under
// it.
export async function pendingWriteRefusal(
  core: OperationCore,
  pending: PendingWrite,
  judged: AdmissionSubject | undefined,
): Promise<OperationFailure | undefined> {
  let admission = await admits(core, pending, judged, 'rehearsal');
  return 'grant' in admission
    ? undefined
    : gateRefusal(core, admission, pending.target, pending.name);
}

// Whether a pending write would be admitted against its target card as stored
// now, outside any lock. This never admits anything: the write is still
// decided under the lock. It answers only what a caller may be told when a
// batch fails before the write was decided. A create against a type has no
// card to judge until it is staged, so it is never taken as admitted here.
export async function pendingWriteHolds(
  core: OperationCore,
  pending: PendingWrite,
): Promise<boolean> {
  let admission = await pendingWriteAdmission(core, pending);
  return admission !== undefined && 'grant' in admission;
}

// The refusal `pendingWriteHolds` finds, in the words the lock would refuse
// the write in against the same card: a predicate that throws is the fault it
// is under the lock, not a refusal. Undefined where the write would be
// admitted.
export async function storedWriteRefusal(
  core: OperationCore,
  pending: PendingWrite,
): Promise<OperationFailure | undefined> {
  let admission = await pendingWriteAdmission(core, pending);
  if (admission === undefined) {
    return notPermitted(pending.target, pending.name);
  }
  return 'grant' in admission
    ? undefined
    : gateRefusal(core, admission, pending.target, pending.name);
}

// The grant that would admit a pending write against its stored target, or
// its refusal. The rehearsal uses the request's scope and trace, so explain
// reports the same grant that passed every predicate and acting-user check.
export async function pendingWriteAdmission(
  core: OperationCore,
  pending: PendingWrite,
): Promise<Admission | undefined> {
  let { target } = pending;
  let url = target.kind === 'instance' ? parseURL(target.url) : undefined;
  if (!url) {
    return undefined;
  }
  let source = await core.readFileAsText(
    `${localPathFor(core, url)}.json` as LocalPath,
  );
  return await admits(
    core,
    pending,
    source === undefined ? undefined : { id: url.href, source },
    'rehearsal',
  );
}

// The grant that admits a pending write against `judged`, or the refusal.
//
// The stored bytes the lock hands in stay authoritative for what a predicate
// reads of the stored source and for the type the write is judged as. A
// predicate judged against the snapshot reads the target's index row as it
// stands when this runs: under the lock, that is the row as the lock found it,
// which is weaker than judging the write against the state it changes. It is
// the window the annotation accepts.
async function admits(
  core: OperationCore,
  { target, decision, scope }: PendingWrite,
  judged: AdmissionSubject | undefined,
  lane: Lane,
  notes?: DecisionNotes,
): Promise<Admission> {
  if (target.kind !== 'instance') {
    // A create against a type, which only a decision resting on predicates
    // leaves to the lock. The card it would mint has no index row, so it has
    // no snapshot to judge.
    if (decision.kind !== 'pending') {
      return GATE_REFUSED;
    }
    let minted = await mintedSubject(core, judged);
    if (!minted) {
      notes?.refused('unmatchable-target');
      return GATE_REFUSED;
    }
    return await firstHolding(
      core,
      decision.grants,
      minted,
      scope,
      lane,
      notes,
    );
  }
  let card = await lockedCard(
    core,
    target.url,
    decision.stored,
    judged?.source,
  );
  if (!card) {
    notes?.storedCardRefused();
    return GATE_REFUSED;
  }
  if (decision.kind === 'granted') {
    return decision.grant;
  }
  // A predicate reads the card's fields, and bytes from beneath an append
  // the batch staged do not say what those will hold.
  if (judged?.beneathAppend) {
    notes?.refused('unmatchable-target');
    return GATE_REFUSED;
  }
  let url = card.url;
  let subject = await storedSubject(
    core,
    url,
    decision.typeDefinition,
    card.resource,
    () => core.indexQueryEngine.instance(url, { includeErrors: true }),
  );
  if (!subject) {
    notes?.refused('unmatchable-target');
    return GATE_REFUSED;
  }
  return await firstHolding(core, decision.grants, subject, scope, lane, notes);
}

// Where a predicate is being judged: at the gate, which decides a read; under
// the write lock, which decides a write; or outside the lock, answering what
// the lock would decide for a caller who has to be told before it runs.
type Lane = 'gate' | 'lock' | 'rehearsal';

// The first grant whose predicate holds for this caller against `subject`, or
// the refusal where none does.
async function firstHolding(
  core: OperationCore,
  grants: MatchedGrant[],
  subject: PredicateSubject,
  scope: GateScope,
  lane: Lane,
  notes?: DecisionNotes,
): Promise<Admission> {
  let stats = policyGateStats(core);
  // A caller who isn't signed in is `"anonymous"` to a predicate, which only
  // a grant whose `where` names them is ever asked about.
  let actor =
    scope.caller.kind === 'user'
      ? scope.caller.actor
      : scope.caller.kind === 'anonymous'
        ? ANONYMOUS_ACTOR
        : undefined;
  // Whether a grant that holds admits the invocation: for a write by a caller
  // who isn't signed in, its acting user has to resolve for the card the write
  // is judged by. What admitted it is recorded, except for a question that
  // decides nothing.
  let admitted = async (candidate: MatchedGrant, judged: PredicateSubject) => {
    if (!(await actingUserHolds(scope, candidate, judged))) {
      return false;
    }
    if (lane !== 'rehearsal' && !scope.advisory) {
      await admittedAs(scope, candidate, judged.instance);
    }
    return true;
  };
  // A predicate that throws is a fault in the policy, but another grant can
  // still hold. Grants union, so the fault is reported only when none does,
  // and the answer is the same whatever order the grants are in. A failure to
  // evaluate a predicate at all is the gate's own, and is raised on the same
  // terms: only when no grant holds, and ahead of a predicate's fault, since
  // the grant it left unjudged might have held.
  let threw = false;
  let failed: { error: unknown } | undefined;
  for (let candidate of grants) {
    let where = candidate.grant.where;
    if (!where) {
      if (await admitted(candidate, subject)) {
        return candidate;
      }
      continue;
    }
    // A predicate that reads the caller never holds for a caller who has no
    // actor, so it is not evaluated for one: asked, it would throw for want of
    // an actor, and turn a grant that doesn't apply into a fault.
    if (actor === undefined && where.readsActor) {
      scope.trace?.evaluated(candidate.grant, 'did-not-hold');
      continue;
    }
    stats.predicateEvaluations++;
    let started = performance.now();
    // A predicate judged against the snapshot does not hold for a target with
    // no index row to read: nothing says what its computed or linked values
    // are. Reading that row is the realm's work, so a failure to read it is
    // the gate's, as a failure inside `evaluate` is.
    let judged: PredicateSubject | undefined;
    let outcome: Awaited<ReturnType<typeof evaluate>>;
    try {
      judged = where.snapshot ? await subject.snapshot?.() : subject;
      outcome = judged
        ? await evaluate(core, candidate, where, judged, actor)
        : 'fails';
    } catch (error: unknown) {
      failed ??= { error };
      continue;
    }
    notes?.evaluated(where, performance.now() - started);
    let said: GateTraceOutcome =
      outcome === 'holds'
        ? 'held'
        : outcome === 'threw'
          ? 'threw'
          : 'did-not-hold';
    scope.trace?.evaluated(candidate.grant, said);
    if (where.snapshot && lane !== 'rehearsal' && !scope.advisory) {
      emitPolicySnapshotRead({
        kind: 'policy-snapshot-read',
        realmURL: core.realmURL,
        actor: scope.caller.kind === 'user' ? scope.caller.actor : null,
        operation: candidate.grant.operation,
        targetType: {
          module: candidate.policyRule.targetType.module,
          name: candidate.policyRule.targetType.name,
        },
        grant: candidate.grant.path,
        decidedAt: lane,
        outcome: said,
        indexed: judged !== undefined,
        hypothetical: scope.trace !== undefined,
      });
    }
    if (outcome === 'holds' && judged && (await admitted(candidate, judged))) {
      return candidate;
    }
    threw ||= outcome === 'threw';
  }
  if (failed) {
    throw failed.error;
  }
  return threw ? GATE_FAULTED : GATE_REFUSED;
}

// Whether `url` is the card the realm's policy key names. The pointer names
// the card either by its id or by its stored `.json`, and the index resolves
// either one to the same card, so both spellings are the same card here.
export async function namesPolicyCard(
  access: OperationPolicyAccess,
  url: URL,
): Promise<boolean> {
  let pointer = await access.policyCard();
  return pointer !== undefined && cardId(pointer) === cardId(url.href);
}

function cardId(href: string): string {
  return href.endsWith('.json') ? href.slice(0, -'.json'.length) : href;
}

// The id of the realm's config card, the card stored at `realm.json`.
function realmConfigCardId(core: OperationCore): string {
  return cardId(pathsFor(core).fileURL('realm.json').href);
}

// Whether `url` is the realm's config card, named either by its id or by that
// stored `.json`.
export function namesRealmConfigCard(core: OperationCore, url: URL): boolean {
  return realmConfigCardId(core) === cardId(url.href);
}

// The ids of the cards that hold this realm's authorization by identity rather
// than by type: its config card, and the card its policy key names when the
// key names one. The gate refuses a grant every operation on either, and a
// search a policy scopes leaves both out of the rows it finds.
export async function authorizationCardIds(
  core: OperationCore,
): Promise<string[]> {
  let pointer = await core.policy?.policyCard();
  return [
    realmConfigCardId(core),
    ...(pointer === undefined ? [] : [cardId(pointer)]),
  ];
}

// Whether any type in an adoption chain, from the key at `from` on, declares
// `name` non-grantable. The keys before `from` are read only as the chain's
// account of the types they extend.
//
// A declaration a subclass writes takes the place of the one it inherits,
// flag and all, and the subclass's author decides what its definition entry
// says. So the flag is read from the types the chain records, not only from
// the definition the name resolved to: a subclass cannot make grantable what
// the type it extends kept out of a policy's reach.
//
// A type whose definition cannot be read might be the one holding the flag, so
// it answers yes. A class its module does not export is one: it has no
// definition entry, and what it declares still reaches its subclasses, so a
// subclass that redeclares one of its operations would drop a flag nothing
// else records. Only the lookup's own "no such type" counts as the realm
// having no definition; any other failure to read one answers yes as well.
//
// The answer depends on the chain's definitions alone, so it is remembered
// while the lookup's definition generation holds the value it had before the
// definitions were read, and for at most `MAX_REMEMBERED_MS`. An edit in this
// process moves the generation, so the next invocation after it reads the
// ancestors afresh. An edit in a peer process moves it when that process's
// invalidation notice arrives, and a notice can be lost. The age bound is
// what keeps a lost notice from leaving a flag unread indefinitely. An answer
// that rests on a type it could not read is never remembered: it refuses
// now, and the next invocation reads again.
//
// An invocation that asks while another is still reading the same chain under
// the same generation waits for that reading rather than starting its own,
// so invocations decided side by side, as a batch's or a capability check's
// pairs are, read each definition once between them.
export async function nonGrantableInChain(
  core: OperationCore,
  types: string[],
  name: string,
  from = 0,
): Promise<boolean> {
  let lookup = core.definitionLookup;
  let generation = lookup.definitionGeneration?.();
  let key = [core.realmURL, name, from, ...types].join('\n');
  let remembered =
    generation === undefined
      ? undefined
      : nonGrantableAnswers.get(lookup)?.get(key);
  let answerSources = nonGrantableAnswerSources(core);
  if (
    remembered &&
    remembered.generation === generation &&
    Date.now() - remembered.at < MAX_REMEMBERED_MS
  ) {
    answerSources.remembered++;
    return remembered.nonGrantable;
  }
  let inFlight =
    generation === undefined
      ? undefined
      : nonGrantableReadings.get(lookup)?.get(key);
  if (inFlight && inFlight.generation === generation) {
    answerSources.joined++;
    return await inFlight.nonGrantable;
  }
  answerSources.read++;
  let nonGrantable = readNonGrantableInChain(
    core,
    types,
    name,
    from,
    key,
    generation,
  );
  if (generation === undefined) {
    return await nonGrantable;
  }
  let readings = nonGrantableReadings.get(lookup);
  if (!readings) {
    readings = new Map();
    nonGrantableReadings.set(lookup, readings);
  }
  let reading = { generation, nonGrantable };
  readings.set(key, reading);
  try {
    return await nonGrantable;
  } finally {
    if (readings.get(key) === reading) {
      readings.delete(key);
    }
  }
}

// Reads the definitions `nonGrantableInChain` answers from, and remembers the
// answer under `key` where the generation it read under allows it.
async function readNonGrantableInChain(
  core: OperationCore,
  types: string[],
  name: string,
  from: number,
  key: string,
  generation: number | undefined,
): Promise<boolean> {
  let lookup = core.definitionLookup;
  let at = Date.now();
  let relativeTo = new URL(core.realmURL);
  let read = async (codeRef: ResolvedCodeRef) => {
    let resolved = core.resolveCodeRef(codeRef, relativeTo);
    if (!resolved) {
      return undefined;
    }
    policyGateStats(core).ancestorDefinitionReads++;
    try {
      return await lookup.lookupDefinition(resolved);
    } catch (e: unknown) {
      if (isFilterRefersToNonexistentTypeError(e)) {
        return undefined;
      }
      throw e;
    }
  };
  let answers = await Promise.all(
    types.slice(from).map(async (_key, offset) => {
      let type = await chainType(types, from + offset, read).catch(
        (e: unknown) => {
          if (isOperationFailure(e)) {
            throw e;
          }
          return undefined;
        },
      );
      if (!type) {
        return 'unreadable' as const;
      }
      let operations = type.definition.operations;
      return Boolean(
        operations &&
        Object.prototype.hasOwnProperty.call(operations, name) &&
        operations[name].nonGrantable,
      );
    }),
  );
  let nonGrantable = answers.some((answer) => answer !== false);
  if (generation !== undefined && !answers.includes('unreadable')) {
    let remembering = nonGrantableAnswers.get(lookup);
    if (!remembering || remembering.size >= MAX_REMEMBERED_ANSWERS) {
      remembering = new Map();
      nonGrantableAnswers.set(lookup, remembering);
    }
    remembering.set(key, { generation, at, nonGrantable });
  }
  return nonGrantable;
}

// What `nonGrantableInChain` last answered for a realm, an operation and a
// chain, per definition lookup, with the definition generation it read under
// and when it began reading. A lookup's map starts over once it holds
// `MAX_REMEMBERED_ANSWERS`, which bounds it without tracking which answers are
// still asked for.
const nonGrantableAnswers = new WeakMap<
  OperationCore['definitionLookup'],
  Map<string, { generation: number; at: number; nonGrantable: boolean }>
>();
const MAX_REMEMBERED_ANSWERS = 10_000;

// The chains `nonGrantableInChain` is reading right now, per definition lookup,
// with the generation each reading began under. An entry lasts only as long
// as its reading, so the map holds no more than the reads in flight.
const nonGrantableReadings = new WeakMap<
  OperationCore['definitionLookup'],
  Map<string, { generation: number; nonGrantable: Promise<boolean> }>
>();

// Where `nonGrantableInChain`'s answers came from, per core: read from the
// definitions, served from a remembered answer, or taken from a reading
// another invocation had in flight. `ancestorDefinitionReads` says how many
// definitions were read; this says which invocations read them, so a count
// that differs from what was expected names the interleaving behind it.
export interface NonGrantableAnswerSources {
  read: number;
  remembered: number;
  joined: number;
}

const answerSourcesByCore = new WeakMap<
  OperationCore,
  NonGrantableAnswerSources
>();

export function nonGrantableAnswerSources(
  core: OperationCore,
): NonGrantableAnswerSources {
  let sources = answerSourcesByCore.get(core);
  if (!sources) {
    sources = { read: 0, remembered: 0, joined: 0 };
    answerSourcesByCore.set(core, sources);
  }
  return sources;
}

// How long a remembered answer holds whatever the generation says. It is the
// five seconds the compiled-policy cache allows an entry between
// revalidations, for the same reason: it bounds how stale a missed
// invalidation notice can leave the answer.
export const MAX_REMEMBERED_MS = 5_000;

// Whether an operation would reach a policy card: read one, read its stored
// bytes, change one, or mint one. `types` is the target's adoption chain: a
// stored card's, the one the bytes a stored-bytes read serves name, or for a
// plain create the chain of the type it mints. A named create mints the type
// its declaration names, whatever type it is invoked on, so that type's chain
// is the one judged.
//
// A policy card's writes are marked non-grantable where its type declares
// them. This covers what those marks cannot reach: its reads, a subtype's own
// named operations, and a create, which a type cannot mark without naming
// what it mints.
//
// A chain that cannot be read might be a policy card's, so it answers yes.
export async function reachesPolicyCard(
  core: OperationCore,
  access: OperationPolicyAccess,
  types: string[],
  definition: OperationDefinition,
): Promise<boolean> {
  let written = mintsDeclaredType(definition)
    ? await mintedChain(core, definition.of)
    : types;
  return !written || access.isPolicyCard(written);
}

// Whether a write mints the type its declaration names, as a named create
// does, rather than writing the type of the target it is invoked on.
function mintsDeclaredType(
  definition: OperationDefinition,
): definition is OperationDefinition & { of: CodeRef } {
  return definition.base === 'create' && Boolean(definition.of);
}

// The adoption chain of the type a named create mints, as the definition
// cache records it beside that type's definition. Undefined when it cannot be
// read.
async function mintedChain(
  core: OperationCore,
  of: CodeRef,
): Promise<string[] | undefined> {
  let resolved = core.resolveCodeRef(of, new URL(core.realmURL));
  return resolved ? await recordedChain(core, resolved) : undefined;
}

// The adoption chain the definition cache records beside a type's
// definition. Undefined when it cannot be read.
async function recordedChain(
  core: OperationCore,
  type: ResolvedCodeRef,
): Promise<string[] | undefined> {
  return (
    await unresolvableAsUndefined(() =>
      core.definitionLookup.lookupDefinitionEntry(type),
    )
  )?.types;
}

// Whether the realm ACL declined this invocation. A caller declined only
// writes keeps the ACL's answer for every read.
function declines(scope: GateScope, base: BaseOperation): boolean {
  return (
    scope.coarseDeclined === 'all' ||
    (scope.coarseDeclined === 'writes' && travelsAsWrite(base))
  );
}

// The adoption chain the index recorded on a card's row. An error row
// describes why the card could not be indexed, and says nothing the gate can
// trust about what the card is. No row at all is its own answer.
async function cardAdoptionChain(
  scope: GateScope,
  url: URL,
): Promise<string[] | typeof GATE_MISSING | undefined> {
  let row = await scope.peekInstance(url);
  if (!row) {
    return GATE_MISSING;
  }
  if (row.type !== 'instance' || !row.types) {
    return undefined;
  }
  return row.types;
}

// What a card that failed to index is known by, for a `read` judged under
// `erroredCardsByKnownType`, where its error row alone matches nothing.
//
// Its stored document comes first: the type the document names, resolved as a
// read of its stored bytes resolves it, with that type's definition, so a
// predicate is judged against the document as it is for a clean card. A card
// whose type resolves but whose visit failed, such as one whose computed field
// throws, is known this way.
//
// Where the document's type no longer resolves, such as a card whose class a
// module write removed, the card is known by the adoption chain its error row
// records, provided that chain starts at the type the document still names.
// The index keeps the last clean visit's chain on the row through a failure,
// so that is the type the card was last indexed as. A row whose chain starts
// anywhere else describes a card the document no longer is. A rule on the
// type that no longer resolves matches nothing, as a rule on any type the
// realm can't load does, so only a rule on a type the card descends from
// admits it.
//
// A path whose stored document is not a card, or a row that records no chain,
// is known by nothing, and matches nothing.
async function erroredCardSubject(
  core: OperationCore,
  scope: GateScope,
  url: URL,
): Promise<MatchedSubject | undefined> {
  let row = await scope.peekInstance(url);
  if (row?.type !== 'instance-error') {
    return undefined;
  }
  let localPath: LocalPath;
  try {
    localPath = `${localPathFor(core, url)}.json` as LocalPath;
  } catch {
    return undefined;
  }
  noteTargetRead(core);
  let content = await core.readFileAsText(localPath);
  let resource = content === undefined ? undefined : cardResourceIn(content);
  if (!resource) {
    return undefined;
  }
  let stored = await cardSourceSubject(
    core,
    pathsFor(core).fileURL(localPath),
    resource,
  );
  if (stored) {
    return stored;
  }
  let adoptsFrom = resource.meta?.adoptsFrom;
  let named = adoptsFrom ? core.resolveCodeRef(adoptsFrom, url) : undefined;
  let recorded = codeRefFromInternalKey(row.types?.[0]);
  let head = recorded ? core.resolveCodeRef(recorded, url) : undefined;
  // The row's chain is keyed without the module's extension, which a
  // document may spell.
  return row.types &&
    named &&
    head &&
    trimExecutableExtension(String(named.module)) ===
      trimExecutableExtension(String(head.module)) &&
    named.name === head.name
    ? { kind: 'card', url, types: row.types, errorRowTypes: true }
    : undefined;
}

// Every grant for `name` in a rule whose type is in the target's adoption
// chain. The index records that chain on the target's row, a type and every
// type it descends from, so a rule on `CardDef` matches every card.
//
// Exported for the query lane, which matches rules the same way against the
// chain of the type a query names, and then reads the filter off each grant
// rather than evaluating its predicate.
export async function matchingGrants(
  policy: CompiledRealmPolicy,
  types: string[],
  name: string,
  access: OperationPolicyAccess,
  // What hears the rules matched: an explain's trace, or a decision record.
  trace?: PolicyRuleMatchRecorder,
): Promise<MatchedGrant[]> {
  let byType = await policyRulesByTypeKey(policy, access);
  let positions = new Set<number>();
  for (let type of types) {
    for (let position of byType.get(type) ?? []) {
      positions.add(position);
    }
  }
  let matched: MatchedGrant[] = [];
  // In policy order, which is the order an explain reports rules in.
  for (let position of [...positions].sort((a, b) => a - b)) {
    let policyRule = policy.rules[position];
    let grants = policyRule.grants.filter((grant) => grant.operation === name);
    trace?.policyRuleMatched(policyRule, grants);
    for (let grant of grants) {
      matched.push({ policyRule, grant, policy });
    }
  }
  return matched;
}

// Every grant in the policy that names `name`, whatever its rule's type, with
// its rule: the grants whose paths, and their rules', decide whether the gate
// reads the target at all.
export function grantsNaming(
  policy: CompiledRealmPolicy,
  name: string,
): PolicyRuleGrant[] {
  return policy.rules.flatMap((policyRule) =>
    policyRule.grants
      .filter((grant) => grant.operation === name)
      .map((grant) => ({ policyRule, grant })),
  );
}

// A grant with the rule it is in. A grant's paths are only half of where it
// applies, so whatever matches a grant's paths takes its rule too.
export interface PolicyRuleGrant {
  policyRule: CompiledPolicyRule;
  grant: CompiledOperationGrant;
}

// Whether a grant's paths, and its rule's, cover a target (ADR 038 §1.1). A
// grant and rule with no path limit cover every target. Where either has a
// limit, they cover only a target whose path is known and falls under one of
// the prefixes of each, so a target the realm can't place is admitted only
// by a grant with no limit in a rule with none.
export function grantCoversPath(
  { policyRule, grant }: PolicyRuleGrant,
  target: TargetPath | undefined,
): boolean {
  return (
    specifierCovers(policyRule.paths, target) &&
    specifierCovers(grant.paths, target)
  );
}

function specifierCovers(
  paths: PathSpecifier | undefined,
  target: TargetPath | undefined,
): boolean {
  if (!paths) {
    return true;
  }
  return (
    target !== undefined &&
    pathSpecifierMatches(paths, target.path, target.kind)
  );
}

// A create's landing as a target path: its file where the create fixes one,
// and otherwise the directory its card lands in.
export function landingTarget(landing: CreateLanding): TargetPath {
  return landing.file !== undefined
    ? { path: landing.file, kind: 'file' }
    : { path: landing.directory, kind: 'directory' };
}

// Whether the realm ignores the path a target is stored at. A directory is a
// create whose card the realm names, so the question is asked of a file in it
// named the way the realm names one: what the realm ignores is the file the
// card is stored at, and a rule naming a directory, such as `Post/`, matches
// the paths beneath it but not the directory's own path.
export async function ignoresTarget(
  core: OperationCore,
  target: TargetPath,
): Promise<boolean> {
  let path =
    target.kind === 'directory'
      ? `${target.path}${uuidV4()}.json`
      : target.path;
  return await core.isIgnored(pathsFor(core).fileURL(path));
}

// Where a subject's target is in the realm for an operation on `base`, or
// undefined where the realm can't place it: a URL outside the realm, an
// unmatched target, or a create with no landing. A create is placed where its
// card lands, whether it is invoked on a type or anchored on a card, and never
// at its anchor. A read of stored bytes is placed at the path it reads, which
// is the target's own, whatever its extension. Anything else on a card is
// placed at the card's stored `.json`, the realm's root naming its index card,
// and on a file at the file's path.
export function targetPathOf(
  core: OperationCore,
  subject: GateSubject,
  base: BaseOperation,
): TargetPath | undefined {
  if (base === 'create') {
    let landing =
      subject.kind === 'type' || subject.kind === 'card'
        ? subject.landing
        : undefined;
    return landing ? landingTarget(landing) : undefined;
  }
  if (subject.kind === 'path') {
    try {
      let { path, directory } = realmPathOf(core, subject.url);
      return { path, kind: directory ? 'directory' : 'file' };
    } catch {
      return undefined;
    }
  }
  if (subject.kind !== 'card' && subject.kind !== 'file') {
    return undefined;
  }
  let local: string;
  try {
    local = localPathFor(core, subject.url);
  } catch {
    return undefined;
  }
  if (subject.kind === 'file' || base === 'readSource') {
    return local === '' ? undefined : { path: local, kind: 'file' };
  }
  return { path: `${local === '' ? 'index' : local}.json`, kind: 'file' };
}

// Each rule's position in its policy, under every key its type is recorded
// under, so matching a target walks its adoption chain rather than every rule
// in the policy: the gate matches once for every invocation it decides, and a
// search once for every realm it scopes.
//
// A compiled policy is held until something it was compiled from moves,
// including the definition of every type its rules name, so its index does not
// change while it is held. A rule whose keys could not be looked up matches
// nothing for this invocation, and an index missing one is not kept, so the
// next invocation asks again.
const typeIndexes = new WeakMap<CompiledRealmPolicy, Map<string, number[]>>();

async function policyRulesByTypeKey(
  policy: CompiledRealmPolicy,
  access: OperationPolicyAccess,
): Promise<Map<string, number[]>> {
  let index = typeIndexes.get(policy);
  if (index) {
    return index;
  }
  let keys = await Promise.all(
    policy.rules.map((policyRule) => policyRuleTypeKeys(policyRule, access)),
  );
  index = new Map();
  for (let [position, policyRuleKeys] of keys.entries()) {
    for (let key of policyRuleKeys ?? []) {
      let positions = index.get(key);
      if (positions) {
        positions.push(position);
      } else {
        index.set(key, [position]);
      }
    }
  }
  if (!keys.includes(undefined)) {
    typeIndexes.set(policy, index);
  }
  return index;
}

// The keys a rule's type is recorded under, or undefined where they could not
// be looked up. Kept per rule, so an index rebuilt because one rule's lookup
// failed asks again for that rule alone.
const typeKeys = new WeakMap<CompiledPolicyRule, string[]>();

async function policyRuleTypeKeys(
  policyRule: CompiledPolicyRule,
  access: OperationPolicyAccess,
): Promise<string[] | undefined> {
  let keys = typeKeys.get(policyRule);
  if (!keys) {
    try {
      keys = await access.typeKeys(policyRule.targetType);
    } catch {
      return undefined;
    }
    typeKeys.set(policyRule, keys);
  }
  return keys;
}

// What a predicate reads: the target's stored source, projected the way a
// mutation program sees it, so a path means the same thing in a predicate as
// in the operation's own program. That is the target's own scalars, contained
// values and relationship links. A computed value and a linked card's fields
// are not there, since those come from the index and lag the stored source. A
// predicate annotated as reading them is judged against `snapshot` instead.
interface PredicateSubject {
  // Undefined for a data file, which has no document to read.
  input: unknown;
  // What `instance()` answers. Absent where there is no card for it to name.
  instance?: Record<string, unknown>;
  // The target as the snapshot holds it, read the first time a predicate asks
  // and undefined where the target has no clean index row. Absent where there
  // is no row to read at all: a data file, or the card a create against a
  // type would mint.
  snapshot?: () => Promise<PredicateSubject | undefined>;
}

// A card's stored source as a predicate reads it. `row` reads the card's
// index row, for a predicate judged against the snapshot.
async function storedSubject(
  core: OperationCore,
  url: URL,
  typeDefinition: Definition | undefined,
  resource: CardResource,
  row?: () => Promise<InstanceOrError | undefined>,
): Promise<PredicateSubject | undefined> {
  let sourcePath = `${localPathFor(core, url)}.json` as LocalPath;
  let at = {
    relativeTo: url,
    linksRelativeTo: pathsFor(core).fileURL(sourcePath),
    targetId: url.href,
  };
  let project = await projector(core, typeDefinition, at);
  let input = project ? attempt(() => project(resource)) : undefined;
  if (input === undefined) {
    return undefined;
  }
  let subject: PredicateSubject = {
    input,
    // What `instance()` answers, as it does for a mutation program.
    instance: { id: url.href, ...(resource.attributes ?? {}) },
  };
  if (row && project && typeDefinition) {
    let snapshot: Promise<PredicateSubject | undefined> | undefined;
    subject.snapshot = () => {
      snapshot ??= (async () => {
        policyGateStats(core).snapshotReads++;
        let indexed = await row();
        let root = await snapshotInput(
          core,
          typeDefinition,
          input,
          indexed,
          project,
          at.relativeTo,
        );
        return root === undefined ? undefined : { ...subject, input: root };
      })();
      return snapshot;
    };
  }
  return subject;
}

// The snapshot a predicate annotated `snapshot: true` is judged against: the
// target's stored source, `stored`, with values from its index row laid under
// it. Laid under, so the stored source answers wherever it holds a value, and
// what a predicate reads of the stored source reads the same as it would
// without the annotation. A computed value is the exception: it is the row's
// to answer, whatever the stored source holds under its key.
//
// Two kinds of value are laid, and nothing else from the row:
//
// - Computed values, from the row's `pristine_doc`: those on the card itself,
//   and those inside a single contained value the stored source holds.
//   Nothing is laid inside a list. A position is an identity only while
//   nothing moves, and the row's copy of a list cannot say which of the
//   card's items it describes.
// - The fields of the card a single link on the card itself points to, from
//   the row's `search_doc`, for a link marked `searchable`. Only where the
//   stored link names the card the row expanded: a row that expanded the card
//   the link used to name says nothing about the one it names now.
//
// The policy compile records a predicate that reads anything else outside the
// stored source (see `policy-tiers.ts`), so no compiled predicate reads a
// value this leaves out.
//
// Undefined where the card has no clean row: it is not indexed yet, or its
// latest visit failed and left an error row.
async function snapshotInput(
  core: OperationCore,
  definition: Definition,
  stored: unknown,
  row: InstanceOrError | undefined,
  project: (resource: CardResource) => unknown,
  relativeTo: URL,
): Promise<unknown> {
  if (!row || row.type !== 'instance') {
    return undefined;
  }
  let pristine = row.instance
    ? attempt(() => project(row.instance as CardResource))
    : undefined;
  // A computed value is the index's to answer. The stored source holds one
  // only where something wrote the card's bytes by hand, since the serializer
  // drops them, and a value it held would otherwise stand in front of the
  // row's however often the card was indexed.
  let source = await withoutComputedValues(
    core,
    definition,
    stored,
    relativeTo,
    new Set(),
  );
  let computeds = await computedValues(
    core,
    definition,
    pristine,
    source,
    relativeTo,
    new Set(),
  );
  let linked = linkedValues(definition, source, row.searchDoc ?? undefined);
  try {
    let bxl = await loadBxlMutation();
    return bxl.mergeBxlMutationOverlays(source, {
      ...(computeds ? { computeds } : {}),
      ...(linked ? { linked } : {}),
      unavailable: [],
    }).root;
  } catch {
    return undefined;
  }
}

// `stored`, a value of `definition`, with every computed value on it and
// inside its single contained values emptied, copying only what changes.
async function withoutComputedValues(
  core: OperationCore,
  definition: Definition,
  stored: unknown,
  relativeTo: URL,
  within: Set<Definition>,
): Promise<unknown> {
  if (!isRecord(stored) || within.has(definition)) {
    return stored;
  }
  let nested = new Set(within).add(definition);
  let copy: Record<string, unknown> | undefined;
  for (let name of Object.keys(definition.fields)) {
    let field = ownField(definition, name);
    if (!field || !hasOwn(stored, name)) {
      continue;
    }
    let value: unknown = stored[name];
    if (field.isComputed) {
      value = null;
    } else if (
      field.type === 'contains' &&
      !field.isPrimitive &&
      isRecord(stored[name])
    ) {
      let contained = await containedDefinition(core, field, relativeTo);
      value = contained
        ? await withoutComputedValues(
            core,
            contained,
            stored[name],
            relativeTo,
            nested,
          )
        : stored[name];
    }
    if (value !== stored[name]) {
      copy ??= { ...stored };
      copy[name] = value;
    }
  }
  return copy ?? stored;
}

// The computed values `pristine` holds for a value of `definition`, beneath a
// value `stored` the stored source holds, keyed as the value's fields are.
async function computedValues(
  core: OperationCore,
  definition: Definition,
  pristine: unknown,
  stored: unknown,
  relativeTo: URL,
  // The types of the values this one is contained in, which a type that
  // contains itself would otherwise walk forever.
  within: Set<Definition>,
): Promise<Record<string, unknown> | undefined> {
  if (!isRecord(pristine) || within.has(definition)) {
    return undefined;
  }
  let nested = new Set(within).add(definition);
  let values: Record<string, unknown> = {};
  for (let name of Object.keys(definition.fields)) {
    let field = ownField(definition, name);
    if (!field || field.query || !hasOwn(pristine, name)) {
      continue;
    }
    if (field.isComputed) {
      values[name] = pristine[name];
    } else if (
      field.type === 'contains' &&
      !field.isPrimitive &&
      isRecord(stored) &&
      isRecord(stored[name])
    ) {
      let contained = await containedDefinition(core, field, relativeTo);
      let beneath = contained
        ? await computedValues(
            core,
            contained,
            pristine[name],
            stored[name],
            relativeTo,
            nested,
          )
        : undefined;
      if (beneath && Object.keys(beneath).length > 0) {
        values[name] = beneath;
      }
    }
  }
  return Object.keys(values).length > 0 ? values : undefined;
}

// The fields of each linked card `searchDoc` expands, keyed by the link that
// points to it, for the single `searchable` links on the card whose stored
// link names that same card.
function linkedValues(
  definition: Definition,
  stored: unknown,
  searchDoc: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!searchDoc || !isRecord(stored)) {
    return undefined;
  }
  let values: Record<string, unknown> = {};
  for (let name of Object.keys(definition.fields)) {
    let field = ownField(definition, name);
    // Only a link the search doc expands, by the rule it is generated by.
    if (
      !field ||
      field.type !== 'linksTo' ||
      field.isComputed ||
      field.query ||
      routesForField(name, field.searchable).length === 0
    ) {
      continue;
    }
    let link = stored[name];
    let expanded = hasOwn(searchDoc, name) ? searchDoc[name] : undefined;
    if (
      isRecord(link) &&
      typeof link.id === 'string' &&
      isRecord(expanded) &&
      expanded.id === link.id
    ) {
      values[name] = expanded;
    }
  }
  return Object.keys(values).length > 0 ? values : undefined;
}

async function containedDefinition(
  core: OperationCore,
  field: FieldDefinition,
  relativeTo: URL,
): Promise<Definition | undefined> {
  let resolved = core.resolveCodeRef(field.fieldOrCard, relativeTo);
  if (!resolved) {
    return undefined;
  }
  return await unresolvableAsUndefined(() =>
    core.definitionLookup.lookupDefinition(resolved),
  );
}

function ownField(
  definition: Definition,
  name: string,
): FieldDefinition | undefined {
  let id = hasOwn(definition.fields, name)
    ? definition.fields[name]
    : undefined;
  return id !== undefined && hasOwn(definition.fieldDefs, id)
    ? definition.fieldDefs[id]
    : undefined;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// What `fn` answers, or undefined when it throws.
function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// A pending write's target card as the lock holds it, or undefined where it is
// no longer a card the write's grants admit (see `StoredCardCheck`): a card
// that is gone, one stored as a type other than the one its grants were
// matched on, or one the write changes that is now a policy card.
//
// A card an earlier entry in the batch removed is judged by nothing too, so a
// write to it is refused. A card an earlier entry appended to is judged by
// the bytes beneath the append, which say what type it is.
async function lockedCard(
  core: OperationCore,
  href: string,
  check: StoredCardCheck | undefined,
  storedSource: string | undefined,
): Promise<{ url: URL; resource: CardResource } | undefined> {
  let url = parseURL(href);
  let resource =
    storedSource === undefined ? undefined : cardResourceIn(storedSource);
  if (!url || !resource || !core.policy || !check) {
    return undefined;
  }
  let adoptsFrom = resource.meta?.adoptsFrom;
  let storedType = adoptsFrom
    ? core.resolveCodeRef(adoptsFrom, url)
    : undefined;
  if (!storedType) {
    return undefined;
  }
  // The chain comes from the definition cache rather than the row, which lags
  // a module edit the way it lags a card's: a type that now extends
  // `RealmPolicy` makes its cards policy cards before they are indexed again.
  // It is read beside the type keys rather than after them, since the lock is
  // held for both.
  let stats = policyGateStats(core);
  stats.lockedTypeReads++;
  let chainRead: Promise<string[] | undefined> | undefined;
  if (check.changesCard) {
    stats.lockedTypeReads++;
    chainRead = recordedChain(core, storedType);
  }
  let keys: string[];
  try {
    keys = await core.policy.typeKeys(storedType);
  } catch {
    return undefined;
  }
  if (!keys.includes(check.matchedType)) {
    return undefined;
  }
  if (chainRead) {
    let chain = await chainRead;
    if (!chain || core.policy.isPolicyCard(chain)) {
      return undefined;
    }
  }
  return { url, resource };
}

// The card a create against a type would mint, as a predicate reads it:
// projected through that card's own type, which for a named create is the type
// its declaration mints rather than the type it is declared on.
async function mintedSubject(
  core: OperationCore,
  minted: AdmissionSubject | undefined,
): Promise<PredicateSubject | undefined> {
  let url = minted ? parseURL(minted.id) : undefined;
  let resource = minted ? cardResourceIn(minted.source) : undefined;
  let adoptsFrom = resource?.meta?.adoptsFrom;
  let type =
    url && adoptsFrom ? core.resolveCodeRef(adoptsFrom, url) : undefined;
  if (!url || !resource || !type) {
    return undefined;
  }
  let definition = await unresolvableAsUndefined(() =>
    core.definitionLookup.lookupDefinition(type),
  );
  let project = await projector(core, definition, {
    relativeTo: url,
    linksRelativeTo: new URL(`${url.href}.json`),
    targetId: url.href,
  });
  let input = project ? attempt(() => project(resource)) : undefined;
  return input === undefined
    ? undefined
    : { input, instance: { id: url.href, ...(resource.attributes ?? {}) } };
}

// What projects a card resource of a type the way a mutation program sees
// it: the stored source, or the row's `pristine_doc`, which describes the same
// card and so goes through the same projection. A projection throws for a
// resource that does not fit the type. Undefined where the type's definition
// is not in hand.
async function projector(
  core: OperationCore,
  typeDefinition: Definition | undefined,
  at: {
    // What the type's own code refs resolve against.
    relativeTo: URL;
    // The file the resource's relationship links are spelled relative to.
    linksRelativeTo: URL;
    // The card the resource is, where there is one yet.
    targetId?: string;
  },
): Promise<((resource: CardResource) => unknown) | undefined> {
  if (!typeDefinition || !core.policy) {
    return undefined;
  }
  let policy = core.policy;
  try {
    let bxl = await loadBxlMutation();
    let schema = await bxl.mutationSchemaForCardSource(typeDefinition, {
      lookupDefinition: async (codeRef) => {
        let resolved = core.resolveCodeRef(codeRef, at.relativeTo);
        return resolved
          ? await core.definitionLookup.lookupDefinition(resolved)
          : undefined;
      },
    });
    return (resource) =>
      bxl.snapshotBxlCardSource({ data: resource }, schema, {
        ...(at.targetId ? { targetId: at.targetId } : {}),
        resolveReference: (reference) =>
          policy.resolvedLink(reference, at.linksRelativeTo),
      });
  } catch (err: unknown) {
    if (isOperationFailure(err)) {
      throw err;
    }
    return undefined;
  }
}

// Whether one predicate holds for this caller. Only `true` holds. Anything
// else it answers fails, and any way the predicate throws is reported as that.
// The one exception is a data file. It has no document, so a predicate that
// throws reaching for one has found nothing, as `readSubject` says, and so it
// does not hold. That is the subject's shape rather than a fault in the policy,
// and it stays a refusal: the same answer as a path with nothing stored at it.
//
// Loading the evaluator and reading the realm's settings are the realm's work,
// not the predicate's, so their failure propagates as the gate's own: an
// infrastructure fault, not one blamed on the policy's author.
//
// It runs through the transform runner, the one BXL entry that carries the
// request context a predicate reads. `params()` is not supplied, so a
// predicate cannot read the payload even where compiling let one through.
//
// `realmConfig()` answers with the settings every operation reads. Those
// follow the index pass of `realm.json`, so a changed setting reaches a
// predicate when that pass lands, as an edit to the policy card reaches it
// when the card's pass lands.
async function evaluate(
  core: OperationCore,
  matched: MatchedGrant,
  where: CompiledPolicyPredicate,
  subject: PredicateSubject,
  actor: string | undefined,
  // What a throw is logged as having been judging, where it isn't a card.
  judging?: string,
): Promise<'holds' | 'fails' | 'threw'> {
  let bxl = await loadBxlTransform();
  let realmConfig = where.canonical.includes('realmConfig')
    ? await core.realmConfig()
    : undefined;
  let policy = where.canonical.includes('policy')
    ? matched.policy.fields
    : undefined;
  try {
    let program = preparedPredicate(core, bxl, where);
    let answer = program.run(subject.input, {
      ...(actor === undefined ? {} : { actor }),
      ...(subject.instance ? { instance: subject.instance } : {}),
      ...(realmConfig === undefined ? {} : { realmConfig }),
      ...(policy === undefined ? {} : { policy }),
    });
    return answer === true ? 'holds' : 'fails';
  } catch (e: unknown) {
    if (subject.input === undefined) {
      return 'fails';
    }
    let judged = subject.instance?.id;
    logThrow(
      core,
      matched,
      where,
      typeof judged === 'string' ? judged : (judging ?? 'its target'),
      actor,
      e,
    );
    return 'threw';
  }
}

// Whether the `where` of a query grant that carries a settled filter holds
// for the caller of one search. Such a predicate reads nothing of the card
// (see `readsNothingOfTheCard`), so it is run once, against no card, with the
// caller, the realm's settings and the policy card's fields, exactly as the
// gate runs it for any card. `actor` is the caller's user id, or
// `ANONYMOUS_ACTOR` for a caller who isn't signed in. Only `true` holds, and a
// throw is logged as any predicate's is, as judging `judging`.
export async function settleForSearch(
  core: OperationCore,
  matched: MatchedGrant,
  actor: string,
  judging = `the cards of ${matched.policyRule.targetType.name} a search would find`,
): Promise<'holds' | 'fails' | 'threw'> {
  let where = matched.grant.where;
  if (!where) {
    return 'fails';
  }
  return await evaluate(core, matched, where, { input: null }, actor, judging);
}

// Each predicate's program, parsed and checked once and run for every subject
// it judges. Keyed on the compiled predicate, so a program lives exactly as
// long as the compiled policy that holds it, and a recompiled policy prepares
// its own. A predicate that fails to prepare is not held, and throws again on
// its next evaluation, as one that throws on every subject does.
const preparedPredicates = new WeakMap<
  CompiledPolicyPredicate,
  PreparedTransformProgram
>();

// How many predicate programs the gate has prepared for a core. Separate from
// `PolicyGateStats`, which counts the work a decision does: a steady policy
// prepares each predicate once however many decisions evaluate it.
const preparationsByCore = new WeakMap<OperationCore, number>();

export function policyPredicatePreparations(core: OperationCore): number {
  return preparationsByCore.get(core) ?? 0;
}

function preparedPredicate(
  core: OperationCore,
  bxl: BxlTransformModule,
  where: CompiledPolicyPredicate,
): PreparedTransformProgram {
  let program = preparedPredicates.get(where);
  if (!program) {
    program = bxl.prepareBxlTransform(where.canonical, {
      syntax: 'solidified',
    });
    preparedPredicates.set(where, program);
    preparationsByCore.set(core, policyPredicatePreparations(core) + 1);
  }
  return program;
}

// A caller who may not read the realm is told of a predicate's fault as a card
// that is not there, so the log is where a policy's author finds it.
//
// It logs one line per predicate a minute at most. A capability check
// evaluates a predicate once for each card it is asked about, and a view asks
// again as it re-renders, so a line for every throw would put the whole view
// into the log at the rate it renders. One line says what the author needs:
// that the predicate throws, on what, and where in the policy card it is. An
// explain answers which card it throws on.
//
// The line carries no card content and no predicate source. BXL's message
// quotes the value it failed on, which can be a whole stored field of the
// governed card, so only the error's kind is logged. The grant's path in the
// card the policy was compiled from names the predicate without quoting it.
//
// A draft's throw is not logged. The draft is in force nowhere, so it is no
// fault in the realm's policy, and the explain that judged it answers
// `predicate-threw` to the one caller who asked.
function logThrow(
  core: OperationCore,
  { grant, policy }: MatchedGrant,
  where: CompiledPolicyPredicate,
  judged: string,
  actor: string | undefined,
  e: unknown,
): void {
  if (policy.draft) {
    return;
  }
  let at = now();
  let last = lastLoggedThrow.get(where);
  if (last !== undefined && at - last < THROW_LOG_INTERVAL_MS) {
    return;
  }
  lastLoggedThrow.set(where, at);
  policyLog.warn(
    `a predicate in the policy of realm ${core.realmURL} threw while ` +
      `deciding whether ${actor ?? 'an anonymous caller'} may invoke ` +
      `"${grant.operation}" on ${judged}: the grant at ${grant.path} of ` +
      `${policy.card} threw ${errorKind(e)}`,
  );
}

// What kind of error a predicate threw, without its message. A transform's
// error carries the phase it failed in, which separates a predicate that
// cannot run at all from one that failed on the values it was handed.
function errorKind(e: unknown): string {
  if (!(e instanceof Error)) {
    return typeof e;
  }
  let name = e.name !== 'Error' ? e.name : e.constructor.name;
  let phase = (e as { phase?: unknown }).phase;
  return typeof phase === 'string' ? `${name} (${phase})` : name;
}

const THROW_LOG_INTERVAL_MS = 60_000;

// When each compiled predicate last logged a throw. Keyed on the compiled
// predicate, so a policy compiled again starts over.
const lastLoggedThrow = new WeakMap<CompiledPolicyPredicate, number>();

// The channel the policy compiler logs its issues on, so every fault in a
// realm's policy is in one place. Created once: each `logger()` call applies
// the configured level again, which would undo a level raised after it.
const policyLog = logger('realm:policy');

function parseURL(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

// The adoption chain of the card stored at `localPath`, judged from its bytes
// as a stored-bytes read judges them: `'not-a-card'` where nothing is stored
// there or what is stored isn't a card document, and undefined for a card
// whose type can't be read, which might be a policy card's.
export async function storedCardChain(
  core: OperationCore,
  localPath: LocalPath,
): Promise<string[] | 'not-a-card' | undefined> {
  let content = await core.readFileAsText(localPath);
  return content === undefined
    ? 'not-a-card'
    : await contentCardChain(core, localPath, content);
}

// The adoption chain of a card whose stored content at `localPath` is
// `content`, judged as `storedCardChain` judges the bytes on disk. History
// reads judge a file's content at a revision with it.
export async function contentCardChain(
  core: OperationCore,
  localPath: LocalPath,
  content: string,
): Promise<string[] | 'not-a-card' | undefined> {
  let resource = cardResourceIn(content);
  if (!resource) {
    return 'not-a-card';
  }
  let fileURL = pathsFor(core).fileURL(localPath);
  let id = new URL(fileURL.href.replace(/\.json$/, ''));
  let adoptsFrom = resource.meta?.adoptsFrom;
  let type = adoptsFrom ? core.resolveCodeRef(adoptsFrom, id) : undefined;
  return type ? await recordedChain(core, type) : undefined;
}

function cardResourceIn(content: string): CardResource | undefined {
  let resource: unknown;
  try {
    resource = (JSON.parse(content) as { data?: unknown }).data;
  } catch {
    return undefined;
  }
  return isCardResource(resource) ? resource : undefined;
}

// BXL's mutation entry, for the projection a predicate reads. Loaded the way
// `executors.ts` loads it, and for the same reason: the specifier stays opaque
// to TypeScript so bxl's sources stay out of every consumer's typecheck.
let bxlMutation: Promise<BxlMutationModule> | undefined;

function loadBxlMutation(): Promise<BxlMutationModule> {
  bxlMutation ??= import('@cardstack/bxl/mutation' as string).then(
    (module) => module as BxlMutationModule,
  );
  return bxlMutation;
}
