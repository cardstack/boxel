import type { ActingUserFailure } from './types.ts';
import { logger } from '../log.ts';
import { callIdField } from '../realm-procedures/call-telemetry.ts';
import type { BaseOperation, OperationErrorCode } from './types.ts';

// ============================================================================
// Per-execution telemetry for an operation that runs a program.
//
// One JSON-object log line per execution on the `boxel:operations` channel —
// the same emit convention as `boxel:client-perf` and `boxel:capture-perf`:
// the whole line is one JSON object carrying an explicit `channel` field, so
// Loki's `| json` parse reads it, and the counts and the duration are flat
// top-level fields so LogQL can `unwrap` any of them directly.
//
// The same record — minus the fields that describe the realm rather than the
// invocation — rides back on the result as `meta.diagnostics`, so a caller can
// see what its own invocation read without going to the logs. Which is the
// point of recording it at all: an operation reads values from three places
// and only one of them is the card's own stored document, so "this program
// read a stale value" and "this program read nothing at all" are otherwise
// indistinguishable from the outside.
// ============================================================================

// Where a value a program read came from. `stored` is the card's own source
// file, the only authoritative layer; the other two are index snapshots, which
// lag the file and can be absent entirely.
export type OperationReadLayer = 'stored' | 'computed' | 'linked';

// Why a snapshot layer had no value at a path: the card has no clean index row
// at all, the value sits behind a link the author did not mark `searchable`,
// or the row is there and simply carries no key for it.
export type OperationMissingReason =
  | 'not-indexed'
  | 'not-searchable'
  | 'key-absent';

// One value a program asked for that no layer could supply.
export interface OperationMissingRead {
  path: string;
  // Never `stored`: the stored document is always there, so a path it holds
  // nothing at is an empty value rather than a missing one.
  layer: Exclude<OperationReadLayer, 'stored'>;
  reason: OperationMissingReason;
}

// What one execution did, as both the log line and the result's diagnostics
// carry it.
export interface OperationDiagnostics {
  // The name the operation was invoked under, which is what an author reads it
  // by. Never the base behavior — a `donate` built on `transform` is reported
  // as `donate`, with `base` alongside it.
  operation: string;
  base: BaseOperation;
  target: string;
  outcome: OperationOutcome;
  // Present only on a refusal, naming what the caller is told.
  code?: OperationErrorCode;
  totalMs: number;
  // One count per layer, over every read the program's expressions resolved.
  // A write location is not a read: it reports through the plan's intents, so
  // a program that only assigns reports no reads at all.
  storedReads: number;
  computedReads: number;
  linkedReads: number;
  missingCount: number;
  missing: OperationMissingRead[];
}

export type OperationOutcome =
  // The program produced a document different from the stored one.
  | 'applied'
  // The program ran and changed nothing, so the card keeps the version it
  // already had.
  | 'unchanged'
  // The operation was refused; nothing was staged.
  | 'refused';

export interface OperationPerfEvent extends OperationDiagnostics {
  realmURL: string;
  // The id the procedure call this execution ran in shares with its other
  // lines (`withCallId`). Absent for a call that has none: every call that
  // didn't come through `/mcp`. The capability, policy-decision,
  // snapshot-read and search-scope records carry it too.
  callId?: string;
  // The authenticated caller, as `actor()` resolves it. Null where the
  // invocation named none.
  actor: string | null;
}

export const OPERATIONS_CHANNEL = 'boxel:operations';

// Test seam, mirroring `emitCapturePerf`'s sink: when set, events go to the
// sink instead of the logger, so a test asserts on records rather than
// scraping stdout.
let operationPerfSink: ((event: OperationPerfEvent) => void) | undefined;

export function setOperationPerfSink(
  sink: ((event: OperationPerfEvent) => void) | undefined,
): void {
  operationPerfSink = sink;
}

// Created lazily: a module-scope `logger()` here can race the circular import
// that installs the log-definitions factory, the same hazard
// `emitCapturePerf` documents.
let operationPerfLog: ReturnType<typeof logger> | undefined;

export function emitOperationPerf(event: OperationPerfEvent): void {
  event = { ...event, ...callIdField() };
  if (operationPerfSink) {
    operationPerfSink(event);
    return;
  }
  (operationPerfLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// Tally the reads one execution resolved, and the ones no layer answered.
// Handed to the executor as a sink it can pass straight to the program runner,
// so counting is one place rather than one per call site.
export class OperationReadTally {
  #counts: Record<OperationReadLayer, number> = {
    stored: 0,
    computed: 0,
    linked: 0,
  };
  #missing: OperationMissingRead[] = [];
  #seen = new Set<string>();

  // One resolved read, in the layer vocabulary the program runner reports.
  record(
    path: string,
    layer: OperationReadLayer,
    unavailable: OperationMissingReason | undefined,
  ): void {
    this.#counts[layer]++;
    if (!unavailable || layer === 'stored') {
      return;
    }
    // A program can read one path many times — once per statement that names
    // it — and the same absence reported twice says nothing the first did not.
    let key = `${layer}:${path}`;
    if (this.#seen.has(key)) {
      return;
    }
    this.#seen.add(key);
    this.#missing.push({ path, layer, reason: unavailable });
  }

  get counts(): Readonly<Record<OperationReadLayer, number>> {
    return this.#counts;
  }

  get missing(): readonly OperationMissingRead[] {
    return this.#missing;
  }
}

// ============================================================================
// Per-request telemetry for a capability check.
//
// On the same channel as an execution, because a check is a gate decision like
// any other and an operator reading policy reach wants both in one place. It
// carries `kind`, which an execution's line does not, so a panel built to show
// realm-authorized callers reaching the policy path excludes checks on that
// field alone. Without it every rendered button would count as policy reach,
// which would make the panel report the shape of a template rather than the
// shape of the traffic.
//
// One line per request rather than one per pair: a check is asked in bulk, a
// per-pair line would put a view's whole render into the log at the rate the
// view re-renders, and the counts below are what a panel plots anyway. The
// pairs themselves are not recorded — a line naming which cards a caller asked
// about would put in the log exactly what the bare-boolean rule keeps off the
// wire.
// ============================================================================

export interface CapabilityCheckEvent {
  kind: 'capability-check';
  realmURL: string;
  // As on `OperationPerfEvent`.
  callId?: string;
  // The authenticated caller, as `actor()` resolves it. Null where the request
  // authenticated nobody.
  actor: string | null;
  // What the realm ACL declined this caller, which is what decides whether any
  // of the pairs reached the policy at all.
  coarseDeclined: 'none' | 'writes' | 'all';
  pairs: number;
  allowed: number;
  conditional: number;
  denied: number;
  // How many `grantedPaths` questions the request asked. `totalMs` includes
  // answering them.
  pathQuestions: number;
  totalMs: number;
}

let capabilityCheckSink: ((event: CapabilityCheckEvent) => void) | undefined;

export function setCapabilityCheckSink(
  sink: ((event: CapabilityCheckEvent) => void) | undefined,
): void {
  capabilityCheckSink = sink;
}

let capabilityCheckLog: ReturnType<typeof logger> | undefined;

export function emitCapabilityCheck(event: CapabilityCheckEvent): void {
  event = { ...event, ...callIdField() };
  if (capabilityCheckSink) {
    capabilityCheckSink(event);
    return;
  }
  (capabilityCheckLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-request telemetry for the lint route's policy admission.
//
// The lint route admits a verified user the realm ACL refused only where the
// realm's policy lets them update at least one module
// (`RouteOptions.admitsOnlyModuleWriters`). That decision is the policy's, so
// it is logged on this channel as the gate's decisions are, and an operator
// tracing why a policy-only writer can't lint finds a line either way. A
// caller the ACL admits, or one who isn't signed in, never reaches the policy
// here and writes no line. Which paths the policy granted is not recorded.
// ============================================================================

export interface LintAdmissionEvent {
  kind: 'lint-admission';
  realmURL: string;
  // The verified user the realm ACL refused.
  actor: string;
  admitted: boolean;
  // The policy couldn't be read far enough to answer, so the caller was
  // refused as the ACL refuses them.
  policyUnreadable: boolean;
  totalMs: number;
}

let lintAdmissionSink: ((event: LintAdmissionEvent) => void) | undefined;

export function setLintAdmissionSink(
  sink: ((event: LintAdmissionEvent) => void) | undefined,
): void {
  lintAdmissionSink = sink;
}

let lintAdmissionLog: ReturnType<typeof logger> | undefined;

export function emitLintAdmission(event: LintAdmissionEvent): void {
  if (lintAdmissionSink) {
    lintAdmissionSink(event);
    return;
  }
  (lintAdmissionLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-evaluation telemetry for a policy predicate judged against a snapshot.
//
// A predicate annotated `snapshot: true` reads the target's computed values or
// its linked cards' values from the index, which lags the card's stored
// source. Each such grant is a window, measured in index latency, during which
// a card that no longer satisfies the predicate is still admitted. This record
// is what lets an operator count the windows a realm has accepted: one line
// each time such a predicate decides an invocation, at the gate or under the
// write lock.
//
// A capability check records nothing, and neither does a prediction of what
// the lock would decide, such as what a refused caller may be told: neither
// decides anything, and a view asks a capability check at the rate it
// renders. An explain decides nothing either. Its
// evaluation at the gate is recorded with `hypothetical` set, so a panel can
// leave it out.
//
// No card content, no target, and no predicate source: the rule's type and the
// grant's place in the policy card say which window was used.
// ============================================================================

export interface PolicySnapshotReadEvent {
  kind: 'policy-snapshot-read';
  realmURL: string;
  // As on `OperationPerfEvent`.
  callId?: string;
  // The caller the predicate was judged for, as `actor()` resolves it. Null
  // where the request authenticated nobody.
  actor: string | null;
  // The operation the grant admits.
  operation: string;
  // The type the grant's rule governs.
  targetType: { module: string; name: string };
  // Where the grant is in the policy card, as `rules[2].grants[1]`.
  grant: string;
  // Where the predicate decided: at the gate, for a read, or under the write
  // lock, for a write.
  decidedAt: 'gate' | 'lock';
  outcome: 'held' | 'did-not-hold' | 'threw';
  // Whether the target had an index row to read. A predicate judged against
  // a card with none does not hold.
  indexed: boolean;
  // Set for an explain, which runs the gate for a named actor rather than for
  // a caller.
  hypothetical: boolean;
}

let policySnapshotReadSink:
  | ((event: PolicySnapshotReadEvent) => void)
  | undefined;

export function setPolicySnapshotReadSink(
  sink: ((event: PolicySnapshotReadEvent) => void) | undefined,
): void {
  policySnapshotReadSink = sink;
}

let policySnapshotReadLog: ReturnType<typeof logger> | undefined;

export function emitPolicySnapshotRead(event: PolicySnapshotReadEvent): void {
  event = { ...event, ...callIdField() };
  if (policySnapshotReadSink) {
    policySnapshotReadSink(event);
    return;
  }
  (policySnapshotReadLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-decision telemetry for the policy gate.
//
// One line each time the gate decides an invocation for a caller the realm ACL
// declined: at the gate for a read, and for a write the gate admits or refuses
// outright; under the write lock for a write the gate left to it. A caller the
// ACL allowed is never judged by the policy and records nothing, so the rate
// of these lines is the rate callers reach the policy at all — the gate-reach
// signal — and a realm whose callers are all realm-authorized should show
// none.
//
// A capability check records no decision: it asks what the gate would decide,
// at the rate a view renders, and its own `capability-check` line counts it.
// An explain's decisions are recorded with `hypothetical` set, since it runs
// the gate for an actor it names rather than for a caller, and a panel counting
// what callers were decided leaves those out.
//
// No card content, no target and no predicate source. The rule and grant
// positions say which part of the policy decided; the policy card says what
// that part holds.
// ============================================================================

// What reached the gate: the request surface an invocation arrived on, and the
// route on it. `internal` is a dispatch made by the realm itself, which names
// no surface.
export type PolicyTransport =
  | 'envelope'
  | 'card-json'
  | 'byte-route'
  | 'explain'
  | 'internal';

export interface PolicyRoute {
  transport: PolicyTransport;
  // The method or route on that surface: `GET`, `HEAD`, `POST`, `PATCH`,
  // `DELETE`, `source`, `module`, `_operations`. Open-ended, since it only
  // labels a panel's series.
  route: string;
}

export const INTERNAL_ROUTE: PolicyRoute = Object.freeze({
  transport: 'internal' as const,
  route: 'internal',
});

// Why the gate decided as it did. A refusal before any predicate ran names the
// rule it refused under, as an explain reports it (`GateTraceRefusal`);
// `predicate` is a refusal no evaluated predicate admitted; `target-missing`
// is a card the index holds no row for; `stored-card-refused` is a write whose
// card the lock found gone, stored as a type other than the one its grants
// were matched on, or stored as a policy card; `policy-unavailable` is a realm whose policy did not compile;
// `predicate-threw` is a fault in a predicate, which the caller may have been
// told as a 404; `gate-failed` is any other failure while deciding.
export type PolicyDecisionReason =
  | 'granted'
  | 'pending'
  | 'non-grantable'
  | 'query-lane'
  | 'authorization-infrastructure'
  | 'automation-script'
  | 'unmatchable-target'
  | 'no-grant'
  | 'outside-paths'
  | 'reads-actor'
  | 'predicate'
  | 'target-missing'
  | 'stored-card-refused'
  | 'policy-unavailable'
  | 'predicate-threw'
  | 'gate-failed';

export interface PolicyDecisionEvent {
  kind: 'policy-decision';
  realmURL: string;
  // As on `OperationPerfEvent`.
  callId?: string;
  // The caller the gate decided for, as `actor()` resolves it. Null where the
  // request authenticated nobody.
  actor: string | null;
  // The name the operation was invoked under, and the behavior it builds on.
  // `base` is null where the decision was made before the operation resolved:
  // a policy that could not be loaded, for a caller who may not read the
  // realm, is answered before anything about the target is read.
  operation: string;
  base: string | null;
  // The type key the grants were matched on: the target's own type, or the
  // type a create mints. Null where the gate refused before typing it.
  targetType: string | null;
  transport: PolicyTransport;
  route: string;
  // What the realm ACL declined the caller: their writes, or everything.
  coarseDeclined: 'writes' | 'all';
  // Where this decision was made. A write the gate left to the lock records a
  // `pending` decision at the gate and its final one under the lock.
  decidedAt: 'gate' | 'lock';
  outcome: 'allow' | 'deny' | 'error' | 'pending';
  reason: PolicyDecisionReason;
  // The rule and grant that admitted the invocation, as `rules[2]` and
  // `rules[2].grants[1]`. Null for anything but an allow.
  rule: string | null;
  grant: string | null;
  // Every rule matched on the target's type, and every grant in them for the
  // operation, comma-separated in policy order. What a denial was judged by.
  rules: string;
  grants: string;
  // The tier the predicates evaluated read: `none` where no predicate ran,
  // `stored` for the card's stored source, `snapshot` where any read the
  // index snapshot (Tier 1 or 2).
  tier: 'none' | 'stored' | 'snapshot';
  // How many predicates ran, and how long they took between them. The rest of
  // `evaluationMs` is matching, typing the target and reading its source.
  predicates: number;
  predicateMs: number;
  // The whole decision, from the gate's entry to its answer.
  evaluationMs: number;
  // Set for an explain, which decides nothing.
  hypothetical: boolean;
}

let policyDecisionSink: ((event: PolicyDecisionEvent) => void) | undefined;

export function setPolicyDecisionSink(
  sink: ((event: PolicyDecisionEvent) => void) | undefined,
): void {
  policyDecisionSink = sink;
}

let policyDecisionLog: ReturnType<typeof logger> | undefined;

export function emitPolicyDecision(event: PolicyDecisionEvent): void {
  event = { ...event, ...callIdField() };
  if (policyDecisionSink) {
    policyDecisionSink(event);
    return;
  }
  (policyDecisionLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-realm telemetry for a search a policy scopes.
//
// A search never passes the gate: each realm it reaches only through its
// policy composes the filters that policy's query grants admit into the
// search. That is a decision too, and the one that decides the most cards, so
// it is recorded once per realm a search consults: `scoped` with the grants
// that contributed a filter, `none` where none did, `failed` where the policy
// could not be judged. A realm the caller reads coarsely is never consulted,
// and records nothing.
// ============================================================================

export interface PolicySearchScopeEvent {
  kind: 'policy-search-scope';
  realmURL: string;
  // As on `OperationPerfEvent`.
  callId?: string;
  actor: string | null;
  // The named query, or `query` for an ad-hoc search.
  operation: string;
  // The anchor types the search names, as `module/name`, comma-separated.
  types: string;
  // The surface the search arrived on: a realm's `_search`, the realm
  // server's `_federated-search`, the operations envelope, an explain, or
  // a connector tool through `/mcp`.
  transport: 'search' | 'federated-search' | 'envelope' | 'explain' | 'mcp';
  outcome: 'scoped' | 'none' | 'failed';
  // The rules and grants that contributed a filter, comma-separated in policy
  // order. Empty for anything but `scoped`.
  rules: string;
  grants: string;
  evaluationMs: number;
  hypothetical: boolean;
}

let policySearchScopeSink:
  | ((event: PolicySearchScopeEvent) => void)
  | undefined;

export function setPolicySearchScopeSink(
  sink: ((event: PolicySearchScopeEvent) => void) | undefined,
): void {
  policySearchScopeSink = sink;
}

let policySearchScopeLog: ReturnType<typeof logger> | undefined;

export function emitPolicySearchScope(event: PolicySearchScopeEvent): void {
  event = { ...event, ...callIdField() };
  if (policySearchScopeSink) {
    policySearchScopeSink(event);
    return;
  }
  (policySearchScopeLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Telemetry for a named query's refusal answered as no rows.
//
// A caller who may not read the realm holding a named query's type is told
// nothing a refusal would say of its declaration: an operation the type
// doesn't declare, params it refuses, and a type that isn't there are each
// answered as a declared query that admits nothing. That is all the response
// may carry, so what the caller would otherwise have been told is recorded
// here, once per refusal answered that way, with why the type's module was
// one they may not read. A count by `code` is what shows real queries taking
// this path, which no 4xx count does, since each is answered with a 200.
// ============================================================================

export interface NamedQueryRefusalHiddenEvent {
  kind: 'named-query-refusal-hidden';
  // The realm the declaration was read through.
  realmURL: string;
  actor: string | null;
  operation: string;
  // The type the request named, as `module/name`.
  on: string;
  // What the refusal would have told the caller.
  status: number;
  code: string;
  // Why the caller was judged unable to read the type's module:
  // - `not-readable`: a realm this server serves holds it, and doesn't let
  //   the caller read it.
  // - `unresolved`: the code ref doesn't resolve to a module.
  // - `unserved`: no realm this server serves holds the module.
  // - `lookup-failed`: asking the realm's permissions threw (see `error`).
  // - `no-lookup`: this realm can't ask another realm's permissions.
  unreadableBecause:
    | 'not-readable'
    | 'unresolved'
    | 'unserved'
    | 'lookup-failed'
    | 'no-lookup';
  // The realm holding the module, where one was found.
  moduleRealm?: string;
  error?: string;
  correlationId: string | null;
}

let namedQueryRefusalHiddenSink:
  | ((event: NamedQueryRefusalHiddenEvent) => void)
  | undefined;

export function setNamedQueryRefusalHiddenSink(
  sink: ((event: NamedQueryRefusalHiddenEvent) => void) | undefined,
): void {
  namedQueryRefusalHiddenSink = sink;
}

let namedQueryRefusalHiddenLog: ReturnType<typeof logger> | undefined;

export function emitNamedQueryRefusalHidden(
  event: NamedQueryRefusalHiddenEvent,
): void {
  if (namedQueryRefusalHiddenSink) {
    namedQueryRefusalHiddenSink(event);
    return;
  }
  (namedQueryRefusalHiddenLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-compile telemetry for a realm's policy.
//
// One line each time a realm's policy cache reads its policy card: a compile,
// or a revalidation that found the compiled policy still current. A policy
// that did not compile as a whole refuses every caller the realm reaches only
// through it, so `uncompilable` is what an operator counts per realm, and the
// durations are what a compile costs the request that waited on it.
// ============================================================================

export interface PolicyCompileEvent {
  kind: 'policy-compile';
  realmURL: string;
  // The policy card the realm's pointer names.
  card: string;
  outcome: 'compiled' | 'revalidated';
  uncompilable: boolean;
  rules: number;
  grants: number;
  issues: number;
  durationMs: number;
}

let policyCompileSink: ((event: PolicyCompileEvent) => void) | undefined;

export function setPolicyCompileSink(
  sink: ((event: PolicyCompileEvent) => void) | undefined,
): void {
  policyCompileSink = sink;
}

let policyCompileLog: ReturnType<typeof logger> | undefined;

export function emitPolicyCompile(event: PolicyCompileEvent): void {
  if (policyCompileSink) {
    policyCompileSink(event);
    return;
  }
  (policyCompileLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ============================================================================
// Per-request telemetry for callers a realm's policy admits without a session.
//
// One line for each such request the realm judges against its anonymous
// controls: one its policy opens the operation to, from a caller who isn't
// signed in. A realm whose policy opens nothing to such callers writes none,
// and answers them as a realm with no anonymous grants always has. The client
// address is recorded as the realm server worked it out, so an operator can
// find the addresses to block and follow one visitor's requests through
// `realm:requests` by the correlation id.
// ============================================================================

export interface AnonymousRequestEvent {
  kind: 'anonymous-request';
  realmURL: string;
  // The operation the route was admitted to, or `*` for a route that runs
  // whatever its request names: the operations envelope and the capability
  // check.
  operation: string;
  route: string;
  // - `admitted`: a grant admitted it and it was counted against the limit.
  // - `infra`: a grant admitted it, from one of the platform's own egress
  //   addresses, which is counted here but never limited or blocked.
  // - `refused`: no grant admitted it, and it was answered as an
  //   unauthenticated request is.
  // - `blocked`: every grant that could admit the caller refused its address
  //   before anything about the target was read (see `blockReason`).
  // - `rate-limited`: the address had used up its limit through every grant
  //   that could admit it, or through the one that did, so it was turned away
  //   whatever it asked for.
  // - `unavailable`: the realm couldn't read or update the address's count,
  //   so it was turned away rather than let through uncounted.
  outcome:
    | 'admitted'
    | 'infra'
    | 'refused'
    | 'blocked'
    | 'rate-limited'
    | 'unavailable';
  // - `blocklist`: a grant's blocklist names the address.
  // - `ip-undetermined`: no address reached the realm.
  // - `blocklist-invalid`: a grant's blocklist produced something that isn't
  //   a list of addresses, which closes it to every such caller.
  // Where grants refused the caller for different reasons, the first of them
  // in the policy card is recorded.
  blockReason?: 'blocklist' | 'ip-undetermined' | 'blocklist-invalid';
  // The grant the request was counted against, by its path in the policy
  // card: the one that admitted it, or for a refusal before anything ran, the
  // first one that could have.
  grant?: string;
  clientIP: string | null;
  // What the caller is counted under: the address, or the /64 an IPv6
  // address is in.
  rateLimitKey?: string;
  // The grant's limit, each half from its expression or the platform's.
  limit?: {
    requests: number;
    windowSeconds: number;
    requestsFrom: 'grant' | 'platform';
    windowSecondsFrom: 'grant' | 'platform';
  };
  // The window's count once this request was counted.
  count?: number;
  // How many units the request was counted as, where it was more than one:
  // a capability check counts one for each pair it asks about.
  cost?: number;
  // For a write, the users it was made as: the acting user each admitting
  // grant names, first admitted first.
  actingUsers?: string[];
  // For a write a grant would otherwise have admitted, why its `actingUser`
  // named no one who may write the realm, by the grant's path in the policy
  // card.
  actingUserFailures?: { grant: string; failure: ActingUserFailure }[];
  retryAfterSeconds?: number;
  correlationId: string | null;
}

let anonymousRequestSink: ((event: AnonymousRequestEvent) => void) | undefined;

export function setAnonymousRequestSink(
  sink: ((event: AnonymousRequestEvent) => void) | undefined,
): void {
  anonymousRequestSink = sink;
}

let anonymousRequestLog: ReturnType<typeof logger> | undefined;

export function emitAnonymousRequest(event: AnonymousRequestEvent): void {
  if (anonymousRequestSink) {
    anonymousRequestSink(event);
    return;
  }
  (anonymousRequestLog ??= logger(OPERATIONS_CHANNEL)).info(
    JSON.stringify({ channel: OPERATIONS_CHANNEL, ...event }),
  );
}

// ---------------------------------------------------------------------------
// Key use
// ---------------------------------------------------------------------------

// One line per `callApi` invocation: which operation sent what where, for
// whom, and how it ended. It is the record of every use a request makes of a
// credential, so it carries no value — not a key, not a filled request, not
// the caller's query string. The URL is the origin and path of the request as
// declared, before any credential is filled into it.
export const KEY_USE_CHANNEL = 'boxel:key-use';

// `sent`: the vendor answered, whatever its status. `refused`: the realm or
// its outbound guard refused, and `code` says why. `failed`: the send broke
// for a reason that is not a refusal.
export type KeyUseOutcome = 'sent' | 'refused' | 'failed';

export interface KeyUseEvent {
  operation: string;
  realm: string;
  // The authenticated caller, or null for one who isn't signed in.
  caller: string | null;
  // Null when the invocation was refused before a URL was built.
  url: string | null;
  outcome: KeyUseOutcome;
  code?: string;
  // The vendor's status, for a request that was answered.
  status?: number;
}

let keyUseSink: ((event: KeyUseEvent) => void) | undefined;

export function setKeyUseSink(
  sink: ((event: KeyUseEvent) => void) | undefined,
): void {
  keyUseSink = sink;
}

let keyUseLog: ReturnType<typeof logger> | undefined;

export function emitKeyUse(event: KeyUseEvent): void {
  recordSafely('key use', () => {
    if (keyUseSink) {
      keyUseSink(event);
      return;
    }
    (keyUseLog ??= logger(KEY_USE_CHANNEL)).info(
      JSON.stringify({ channel: KEY_USE_CHANNEL, ...event }),
    );
  });
}

// ---------------------------------------------------------------------------
// Change journal
// ---------------------------------------------------------------------------

// One record per change-journal insert a writer attempted: how long it took
// and whether it wrote a row, wrote none because the realm records no history,
// or failed. `withChangeEvent` and `appendStandaloneChangeEvent`, in
// `realm-history.ts`, write them. A writer whose event commits with
// its own write is reported once its transaction has finished, so `written`
// means the event committed. `failed` is an append that left no event: the
// insert failed, or it wrote the event and the writer's transaction then
// failed to commit, which the record reports with that transaction's error.
// An insert that fails inside a transaction rolls back to the journal's
// savepoint, and the write's own rows still commit unless that rollback or
// the transaction itself fails. Either way this record is what shows the
// realm's history is missing the change's attribution.
export const CHANGE_JOURNAL_CHANNEL = 'boxel:change-journal';

export type ChangeJournalOutcome = 'written' | 'skipped' | 'failed';

export interface ChangeJournalEvent {
  realm: string;
  outcome: ChangeJournalOutcome;
  durationMs: number;
  paths: number;
  partial: boolean;
  error?: string;
}

let changeJournalSink: ((event: ChangeJournalEvent) => void) | undefined;

export function setChangeJournalSink(
  sink: ((event: ChangeJournalEvent) => void) | undefined,
): void {
  changeJournalSink = sink;
}

let changeJournalLog: ReturnType<typeof logger> | undefined;

export function emitChangeJournal(event: ChangeJournalEvent): void {
  recordSafely('change journal insert', () => {
    if (changeJournalSink) {
      changeJournalSink(event);
      return;
    }
    let log = (changeJournalLog ??= logger(CHANGE_JOURNAL_CHANNEL));
    let line = JSON.stringify({ channel: CHANGE_JOURNAL_CHANNEL, ...event });
    // A realm that records no history skips every write. That is the common
    // case while recording is off, so it is logged only on request.
    if (event.outcome === 'skipped') {
      log.debug(line);
    } else {
      log.info(line);
    }
  });
}

// Build and write one record, logging and swallowing anything that throws on
// the way. A record describes a decision and never changes one: a sink or a
// log transport that throws must not turn an admitted invocation into a 500,
// or replace the error the decision itself raised.
export function recordSafely(kind: string, record: () => void): void {
  try {
    record();
  } catch (e: unknown) {
    (recordFailureLog ??= logger('realm:policy')).warn(
      `could not record a ${kind} on ${OPERATIONS_CHANNEL}: ` +
        (e instanceof Error ? e.message : String(e)),
    );
  }
}

let recordFailureLog: ReturnType<typeof logger> | undefined;

// Elapsed milliseconds since `started`, a `performance.now()` reading, to the
// hundredth. A decision is commonly well under a millisecond, which a whole
// number would report as nothing.
export function elapsedMs(started: number): number {
  return Math.round((performance.now() - started) * 100) / 100;
}
