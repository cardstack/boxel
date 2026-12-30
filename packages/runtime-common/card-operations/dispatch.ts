import type { Readable } from 'stream';
import { RealmPaths, ensureTrailingSlash, type LocalPath } from '../paths.ts';
import { urlNamesFile } from '../file-def-code-ref.ts';
import { codeRefFromInternalKey, trimExecutableExtension } from '../index.ts';
import { baseRealm } from '../constants.ts';
import { indexedInstance, readOperation } from './read.ts';
import {
  callApiOperation,
  type AnonymousCallApiCaller,
  type CallApiMode,
  type CallApiRunMeter,
  type CallApiSender,
} from './call-api.ts';
import { readSourceOperation } from './read-source.ts';
import {
  readHistoryOperation,
  type OperationHistoryAccess,
} from './read-history.ts';
import { readAtRevisionOperation } from './read-at-revision.ts';
import { dryRunRevertOperation } from './dry-run-revert.ts';
import { revertHistoryOperation } from './revert-history.ts';
import type { PolicyAuditOptions } from '../policy-share-audit.ts';
import type { WriteContext } from '../realm-history.ts';
import {
  hasTransforms,
  runInputTransform,
  runOutputTransform,
  type TransformContext,
} from './transforms.ts';
import {
  actingUserResolver,
  GATE_FAULTED,
  GATE_MISSING,
  GATE_REFUSED,
  gateOperation,
  gateRefusal,
  grantCoversPath,
  grantsNaming,
  ignoresTarget,
  landingTarget,
  leavesToLock,
  loadPolicy,
  noteTargetRead,
  recordPolicyLoadFailure,
  type CreateLanding,
  type GateSubject,
  type TargetPath,
  notPermitted,
  targetPathOf,
  type GateDecision,
  type LoadedPolicy,
  type OperationPolicyAccess,
} from './gate.ts';
import { createLanding } from './executors.ts';
import {
  resolveDeclaredDirectory,
  type DeclaredDirectory,
} from './create-placement.ts';
import { AnonymousRequest } from './anonymous-request.ts';
import type { GateTrace } from './gate-trace.ts';
import { INTERNAL_ROUTE, type PolicyRoute } from './telemetry.ts';
import { explainOperation, type TargetRealm } from './explain.ts';
import type { CompiledPolicyCard } from './policy.ts';
import { validateOperation } from './validate.ts';
import {
  DEFINITION_FREE_BASE_OPERATIONS,
  OperationFailure,
  isDocumentResult,
  readLinkStrategyOf,
  isOperationFailure,
  unshareableFormatsOf,
  isHeadResult,
  isCallApiResult,
  travelsAsWrite,
  isDefinitionFreeBaseOperation,
  isRealmPathOperation,
  isWrite,
  type BaseOperation,
  type OperationDefinition,
  type OperationError,
  type OperationResult,
  type OperationRequest,
  type OperationSourceBody,
  type OperationTarget,
  unresolvableAsUndefined,
} from './types.ts';
import {
  PRERENDERED_HTML_FORMATS,
  type PrerenderedHtmlFormat,
} from '../prerendered-html-format.ts';
import type { LinkStrategy } from '@cardstack/base/operations';
import {
  isResolvedCodeRef,
  type CodeRef,
  type ResolvedCodeRef,
} from '../code-ref.ts';
import type { Definition } from '../definitions.ts';
import type { JsonValue } from '../json-validation.ts';
import type {
  EntryCollectionDocument,
  SingleCardDocument,
  SingleFileMetaDocument,
} from '../document-types.ts';
import type { LooseCardResource, FileMetaResource } from '../resource-types.ts';
import type { InstanceOrError, IndexedFile } from '../index-query-engine.ts';
import type {
  CrossRealmReader,
  SearchResult,
} from '../realm-index-query-engine.ts';
import type { SearchEntryQuery } from '../search-entry.ts';
import type { Query } from '../query.ts';

// ============================================================================
// Running an operation.
//
// Dispatch answers one question — "given a target and a name, which built-in
// behavior is this, and is the target allowed to carry it out?" — and then
// hands the request to that behavior's executor. Everything it consults is
// data: the target's stored JSON names its type, the type's definition-cache
// entry carries the lowered operation, and the executor works from the search
// index. No card JavaScript is loaded anywhere on this path, which is the
// property the whole design exists to hold: card modules are author-written
// and the realm is a trusted context.
// ============================================================================

// The realm's collaborators, narrowed to what an operation actually uses. The
// core is handed these rather than a `Realm` so it stays testable in isolation
// and, more importantly, so no operation resolves an identifier itself: a
// `VirtualNetwork` resolves author-controlled ones, and steering a lookup is
// not something author-written code should be able to do in a trusted context.
// So the two resolutions a behavior needs arrive already done, as plain
// functions the realm binds to its own fetch layer.
//
// Nothing here is a network capability. A behavior that turns out to need one
// should add it deliberately, in the narrowest form that behavior needs, and
// say what it is for — not inherit a general `fetch`.
export interface OperationCore {
  // The realm every target of this core belongs to. Local paths are derived
  // from it, so a target outside it is not this core's to serve.
  realmURL: string;
  definitionLookup: OperationDefinitionLookup;
  indexQueryEngine: OperationIndexQueryEngine;
  // The target's source file as stored on disk, decoded as text, by local
  // path. The index is what a read serves, so this is how a behavior
  // distinguishes "no such card" from "the write landed and the index row is
  // still coming".
  readFileAsText(localPath: LocalPath): Promise<string | undefined>;
  // The stored bytes at a local path, opened the way the realm's own byte
  // serve opens them, with the realm's own refusals applied: a path it will
  // not serve — the realm root, which is a directory, or a name nothing is
  // stored under — answers undefined. It applies no refusal to a name as
  // such, which is what keeps this in step with the byte routes: they serve a
  // card's `.json` and an `_`-prefixed file alike, so a read of stored bytes
  // has to reach both.
  //
  // `content` is unread until it is touched. The adapter opens a real stream
  // on first touch, so a caller that wants only the metadata must leave it
  // alone rather than open and strand one.
  openStoredFile(
    localPath: LocalPath,
  ): Promise<OperationStoredFile | undefined>;
  // The version and creation time of the bytes at `file`, resolved by the
  // realm because it owns both its file-meta row and how a fingerprint is
  // reached for a path the row does not describe.
  //
  // `file` is the handle the caller will serve from, not just its path. The
  // realm validates its recorded hash against that handle's size, since a
  // `version` identifying bytes other than the ones it is returned with is
  // what a conditional GET would build a wrong validator from, and where it
  // has to read the file to fingerprint it, it reads bounded ranges of that
  // same handle. What it never reads is the handle's `content`: that is the
  // single-use body a full read returns and a headers-only read leaves
  // untouched, so both modes reach the same version at the same cost and
  // neither spends the other's.
  storedFileMeta(
    localPath: LocalPath,
    file: OperationStoredFile,
    opts?: { skipContentFingerprint?: boolean },
  ): Promise<OperationStoredFileMeta>;
  // The realm's own settings, as `realmConfig()` answers with them. Reached
  // only by an operation's transform stages, and only when a stage's program
  // names a setting — the coordinator has its own reader for the write path,
  // for the same value read at a different moment.
  realmConfig(): Promise<Record<string, JsonValue>>;
  // Whether the realm's ignore rules exclude this URL. An ignored path is
  // never visited, so no amount of waiting produces an index row for it.
  isIgnored(url: URL): Promise<boolean>;
  // The file-meta document for a path that holds bytes rather than a card, as
  // the card+json read serves it: derived from the bytes on disk. Undefined
  // when the path is not a servable file, including when a sibling `.json`
  // makes it a card's source rather than a file.
  fileMetaDocument(
    localPath: LocalPath,
  ): Promise<SingleFileMetaDocument | undefined>;
  // A code ref with its module absolutized against `relativeTo`. The realm
  // owns identifier resolution, so it hands the resolved ref down rather than
  // letting an operation resolve one itself.
  resolveCodeRef(
    codeRef: CodeRef,
    relativeTo: URL,
  ): ResolvedCodeRef | undefined;
  // The type of the file at this URL. A file names its type by its extension
  // rather than in stored JSON, and the mapping resolves module specifiers, so
  // the realm supplies it bound for the same reason `resolveCodeRef` is. It
  // reads nothing — the answer is a table lookup on the extension, the same one
  // that stamps `adoptsFrom` on the document a file read serves. The type it
  // names is then looked up in the definition cache like any other, so a file
  // read does cost a definition lookup even though this function costs none.
  fileDefCodeRef(url: URL): CodeRef;
  // Rewrite a document's instance ids into canonical prefix form, in place.
  // The mapping lives in the realm's fetch layer, so this arrives as a bound
  // function for the same reason `resolveCodeRef` does.
  unresolveInstanceIds(doc: {
    data: LooseCardResource | FileMetaResource;
    included?: (LooseCardResource | FileMetaResource)[];
  }): void;
  // What the policy gate reads for a caller the realm ACL declined. A core
  // without it admits no such caller.
  policy?: OperationPolicyAccess;
  // The realm that serves `href`, and the URL `href` resolves to there, for
  // the explain operation, which runs that realm's policy gate. A target
  // commonly lives in a realm other than the policy card's, so this reaches
  // any realm the server serves, on the server's own authority: the explain
  // judges for itself what its caller may be told. Undefined where no realm
  // this server serves holds `href`. A core without it explains nothing.
  targetRealm?(href: string): Promise<TargetRealm | undefined>;
  // The policy card at `card` compiled as a realm that names it compiles it,
  // on the server's own authority, for the validate operation, with every URL
  // compiling read. Compiled from what the card's latest index visit recorded,
  // and neither cached nor put in force anywhere. A core without it validates
  // nothing.
  compilePolicyCard?(card: URL): Promise<CompiledPolicyCard>;
  // The realm this server serves `href` from, and whether `caller` may read
  // it by that realm's own permissions, reached on the server's own authority
  // as an explain reaches a target's realm. An archived realm, which answers
  // every request with a refusal, is one no caller may read. Undefined where
  // no realm this server serves holds `href`: the definition lookup reads such
  // a module as the owner of the realm asking, as it does for every card in
  // that realm.
  readsRealmOf?(
    href: string,
    caller: ScopeCaller,
  ): Promise<{ realm: string; read: boolean } | undefined>;
  // Sends a `callApi`'s request through the realm server's guarded outbound
  // client. A core without it sends nothing.
  callApi?: CallApiSender;
  // The realm's history, which the history operations read. A core without
  // it records none, and they answer `history-unavailable`.
  history?: OperationHistoryAccess;
}

// The realm's own `FileRef`, narrowed to what a stored-bytes read uses. Stated
// here rather than imported so the core does not depend on the realm module it
// is a collaborator of.
export interface OperationStoredFile {
  path: LocalPath;
  // A lazy getter on every adapter that can stream: reading it opens the
  // stream, so the headers-only mode leaves it untouched. Typed as the body a
  // stored-bytes read answers with, since it is handed through unchanged.
  content: OperationSourceBody;
  lastModified: number;
  // The byte size where the adapter knows it from the stat it already
  // performed, and absent where knowing it would cost reading the bytes.
  size?: number;
  // A bounded read of `[start, end]`, both inclusive, present where the
  // adapter can serve one without materializing the rest. It is what lets a
  // version be read from a file without streaming it, so an adapter that
  // offers none simply has no version to report for a path the realm holds no
  // record of.
  createRangeStream?: (
    start: number,
    end: number,
  ) => ReadableStream<Uint8Array> | Readable;
  // Opens `content` and reports the byte length of exactly what it delivers,
  // where the adapter can measure what it opened; `size` above is the stat
  // the handle opened with, which a write elsewhere can leave describing a
  // version of the file the stream does not read. The content returned is
  // the stream `content` yields. Undefined when the open finds the file gone,
  // which the handle's stat can miss when another host deleted it.
  openContent?: () => Promise<
    | {
        content: OperationSourceBody;
        size?: number;
        // The opened content's modification time, in milliseconds.
        lastModifiedMs?: number;
      }
    | undefined
  >;
}

export interface OperationStoredFileMeta {
  // The content hash of the stored bytes, absent only where the realm can
  // neither recall one nor read one within a bounded cost.
  version?: string;
  // Epoch seconds, absent where the realm holds no record of this path.
  createdAt?: number;
}

// `CachingDefinitionLookup`, narrowed to the reads an operation makes.
export interface OperationDefinitionLookup {
  lookupDefinition(codeRef: ResolvedCodeRef): Promise<Definition | undefined>;
  // A type's definition with the adoption chain recorded beside it, from one
  // read of its entry, for a type target the policy gate judges by that chain.
  lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<{ definition: Definition; types: string[] } | undefined>;
  // Moves whenever a definition the lookup serves may have changed. See
  // `DefinitionLookup.definitionGeneration`.
  definitionGeneration?(): number;
}

// `RealmIndexQueryEngine`, narrowed to the reads an operation makes.
export interface OperationIndexQueryEngine {
  cardDocument(
    url: URL,
    opts?: {
      loadLinks?: boolean;
      skipQueryBackedExpansion?: boolean;
      resolveLinksOnly?: boolean;
      skipLinkAssemblyBudget?: boolean;
      crossRealmReader?: CrossRealmReader;
      onCrossRealmRead?: () => void;
      onCrossRealmLinkWithheld?: (url: string) => void;
      scopeQueryField?: (query: Query) => Promise<Query | undefined>;
    },
  ): Promise<SearchResult | undefined>;
  instance(
    url: URL,
    opts?: { includeErrors?: true },
  ): Promise<InstanceOrError | undefined>;
  file(url: URL): Promise<IndexedFile | undefined>;
  // The entries matching a parsed query, which is how an entry that describes
  // its target rather than naming one finds the cards it runs against. Scoped
  // to this realm by the engine itself — a `RealmIndexQueryEngine` is one
  // realm's — which is what makes a found target inside this realm a property
  // of the machinery rather than a check.
  searchEntries(
    query: SearchEntryQuery,
    // The wall-clock budget's signal, so an abandoned search stops rather
    // than running on under a request that has already been answered.
    opts?: { signal?: AbortSignal },
  ): Promise<EntryCollectionDocument>;
}

export interface RunOperationOptions {
  // The request a caller who isn't signed in made this invocation in. Its
  // grants judge the invocation, and it records the grant that admitted it, so
  // the request is counted against that grant's limit. Without it, the
  // invocation is judged in a request of its own.
  anonymousRequest?: AnonymousRequest;
  // The gate's decision about this very invocation, where the caller already
  // resolved it in the same request: the operations envelope resolves every
  // entry before it runs any. The read then runs on that decision rather than
  // asking the gate again, so its predicates are evaluated, and the decision
  // recorded, once. It is judged as `resolveOperation` judges one, so a write
  // left to the lock and an archived realm's seal are refused here as there.
  gated?: GatedOperation;
  // The context the request's writes carry, for an operation that commits
  // its own batch rather than one the envelope stages: a revert.
  writeContext?: WriteContext;
  // The caller's policy audit, for the same operation's commit (see
  // `CommitBatchOptions.policyAudit`).
  policyAudit?: PolicyAuditOptions;
  // The metadata a response's headers are computed from, and no body: for a
  // `read` the four values the card+json headers rest on and no document, for
  // a `readSource` everything but the bytes. What a `HEAD`, or a conditional
  // `GET` deciding on a validator, asks for. Ignored by every other behavior.
  headersOnly?: true;
  // Leave a query-backed field unexpanded. A render inside a prerender request
  // must not recurse back into the search that would resolve one, so a read
  // serving that request says so here — the same control the card+json GET
  // applies from `isDuringPrerenderRequest`.
  skipQueryBackedExpansion?: boolean;
  // Answer a card's links rather than side-loading them: the document names
  // what it points at and `included` stays empty. A read serving a request
  // that only needs the card's own fields says so here, and the validator the
  // caller emits has to fold it in, since it distinguishes two documents
  // assembled from the same index row.
  resolveLinksOnly?: boolean;
  // Exempt this read's link assembly from the assembled-resource budget. Set
  // for a read serving a prerender request, whose closure is rendered into HTML
  // that outlives the request: a clipped one would be cached, and the cached
  // copy carries no way to say it was clipped. Derived from the same signal as
  // `skipQueryBackedExpansion`, which is already part of the response cache's
  // key — so the two shapes never share a cache entry.
  skipLinkAssemblyBudget?: boolean;
  // Who a read's document is served to, which a card it carries from another
  // realm is fetched as, and what fires when one was (see
  // `CrossRealmReader`). Absent, another realm is read as this realm's owner.
  crossRealmReader?: CrossRealmReader;
  onCrossRealmRead?: () => void;
  // Fires for each linked card in another realm that realm would not give the
  // reader, which the document then names without carrying.
  onCrossRealmLinkWithheld?: (url: string) => void;
  // The query a query field of the document runs in this realm for its
  // reader, or undefined where it admits none of their rows. Absent, it runs
  // as declared (see `RealmIndexQueryEngine`'s option of the same name).
  scopeQueryField?: (query: Query) => Promise<Query | undefined>;
  // The request this invocation arrived in is part of a render, which a
  // `callApi` refuses: a render is replayed and its output shared, so it may
  // not send requests on anyone's behalf. The realm sets it for a request
  // marked as a prerender's own fetch and for one made on a realm-authority
  // session, which only a realm rendering its own cards holds.
  duringPrerender?: boolean;
  // How a `callApi` invocation arrived, which decides whether a binding
  // approved for automations only fills its slots. Absent is `interactive`: the
  // realm sets `automation` only for a call carrying an automation run's
  // token.
  callApiMode?: CallApiMode;
  // The automation run an `automation` invocation belongs to, which each use
  // of a key it makes is recorded under.
  automationRunId?: string;
  // Holds an `automation` invocation to its automation's declaration and its
  // run's caps (see `CallApiRunMeter`).
  callApiRunMeter?: CallApiRunMeter;
  // Where a `callApi` invoked by a caller who isn't signed in was admitted
  // from, which the share filling its slots counts them by. A request the
  // realm admitted without a session from an address it couldn't place sets
  // none, and a keyed `callApi` is refused to it.
  callApiAnonymous?: AnonymousCallApiCaller;
  // Report a stored-bytes read's `version` only where the realm already
  // recorded one, rather than reading the file to fingerprint it.
  //
  // A recorded hash is free: it arrives on the same row the creation time does.
  // Computing one is not — it reads up to the whole-content limit and hashes it
  // synchronously — and the realm records a hash only for a path written
  // through its own write API, so every file that reached disk another way
  // (a deploy, a seeded realm) would pay that read on every request. A caller
  // that does not validate on `version` says so here and gets null for the
  // paths a hash would have had to be read for.
  skipContentFingerprint?: boolean;
  // Answer without the realm's record of the path at all: `created` and
  // `version` both null, and the row they come from left unread. That row is
  // the only database work a stored-bytes read does, so a caller that reads
  // neither value pays for neither.
  //
  // It is not only a saving. A caller may be holding a pinned pool connection
  // for the whole of the work the read sits inside — the coordinated module
  // compile does — and there a second checkout is what the coordination is
  // built to avoid, not merely a cost. Such a caller has to be able to say
  // that this read touches no connection.
  skipStoredFileMeta?: boolean;
}

// One request's memo of the index-row peek. Dispatch reads a card's row to
// learn its type — a file's comes from its extension instead — and a behavior
// often wants the same row, a headers-only read wanting nothing else. Both go through here so one invocation costs one
// read of a row rather than one per reader, and so every reader sees the same
// snapshot of it. The memo lives for the invocation and no longer: a core is
// long-lived and must never hold a card's row across requests.
//
// A scope also says who the invocation is for and whether the realm ACL
// declined them. Those are the facts the policy gate reads that the target
// does not carry (see `GateScope`). They travel here rather than as
// parameters of `resolveOperation` because the scope already reaches every
// place an operation is resolved. A create's payload is not among them: a
// create against a type is judged by the card it mints once staged, and a
// named create anchored on a card by that card.
export interface OperationScope {
  peekInstance(url: URL): Promise<InstanceOrError | undefined>;
  readonly caller: ScopeCaller;
  // What the realm ACL declined for the request this invocation belongs to.
  // Where it declined an invocation, the policy gate decides whether it runs;
  // everywhere else the gate does nothing at all.
  readonly coarseDeclined: CoarseDeclined;
  // Where the policy gate records how it reached its decision, for an explain
  // to report, or for a capability check to read why the gate refused. Absent
  // on every invocation a caller makes.
  readonly trace: GateTrace | undefined;
  // Set for a capability check, which asks what the gate would decide and
  // invokes nothing, so nothing it evaluates is recorded as a decision.
  readonly advisory: boolean;
  // The request surface and route this invocation arrived on, which the
  // gate's decision record names (see `PolicyDecisionEvent`).
  readonly route: PolicyRoute;
  // Which grants may admit the request where it authenticated nobody, which
  // did, and who its writes are made as (see `AnonymousRequest`). One for the
  // request, shared by every scope derived from this one.
  readonly anonymousRequest: AnonymousRequest;
  // The archived realm's refusal, where the realm holds one for this caller
  // (see `OperationRequest.seal`). `resolveOperation` answers with it what the
  // gate grants.
  readonly seal: Error | undefined;
  // Set where the gate judges a `read` of a card that failed to index by the
  // type its stored document names, where that type still resolves, rather
  // than refusing it for its error row (see `erroredCardSubject` in `gate.ts`). Only the indexing errors
  // report sets it, for a writer the policy judges reading the cards their own
  // write left in error.
  readonly erroredCardsByStoredType: boolean;
  // A scope for another invocation in the same request, sharing this one's row
  // memo so the invocations of one request still cost one read of each row
  // between them. The caller, the ACL's verdict, the seal, whether the
  // request is advisory and how errored cards are read carry over unless
  // named, and so does its route; a trace belongs to one invocation and never
  // does.
  derive(invocation: ScopeInvocation): OperationScope;
}

// Who an operation is being resolved for.
//
// `anonymous` is a request that authenticated nobody, and is kept apart from
// a user whose id happens to be empty: absence is what makes a predicate that
// reads the actor refuse rather than match, so it cannot be spelled as a value
// a predicate could compare against.
//
// `unattributed` is a resolution made with no request's caller in hand at all
// — the read-shape question, which asks what kind of read a target has so a
// handler can decide whether to answer from its validator, and says nothing
// about who may run it. It is also what a scope built without saying is, so
// that a caller has to name the caller to have one.
export type ScopeCaller =
  | { kind: 'user'; actor: string }
  | { kind: 'anonymous' }
  | { kind: 'unattributed' };

export interface ScopeInvocation {
  caller?: ScopeCaller;
  coarseDeclined?: CoarseDeclined;
  trace?: GateTrace;
  seal?: Error;
  advisory?: boolean;
  route?: PolicyRoute;
  erroredCardsByStoredType?: boolean;
  // The request's anonymous admission, where its caller supplies the one its
  // records read from. Otherwise any grant that opens anything to callers who
  // aren't signed in may admit one, and acting users resolve through the
  // realm's policy access.
  anonymousRequest?: AnonymousRequest;
}

// What the realm ACL declined for a request, judged per invocation rather than
// once for the request, since one request can carry reads and writes.
//
// - `none`: a caller the ACL allowed, or a request it never judged.
// - `writes`: a caller who may read the realm and not write it, on a request
//   that writes. Their reads are the ACL's to answer, and only their writes
//   are the policy's.
// - `all`: a caller who may do neither.
export type CoarseDeclined = 'none' | 'writes' | 'all';

// The scope caller for a request's actor, which transports carry as a string
// that is empty when nobody signed in.
export function scopeCallerFor(actor: string): ScopeCaller {
  return actor ? { kind: 'user', actor } : { kind: 'anonymous' };
}

// The realms this server serves that one of the URLs is in, each once in the
// order first read, when the caller may read every one of them. Undefined
// when they may not, and from a core that cannot say.
//
// This is the one reader gate for what compiling a policy reports, since what
// it reports describes the definitions compiling read: a validate and an
// explain against a draft both answer only when this is defined. An archived
// realm is one no caller may read, so a definition read from one refuses the
// answer. A URL no realm here serves is skipped: the definition lookup reads
// it as the owner of the realm asking, as every card in that realm reads it.
export async function servedRealmsRead(
  core: OperationCore,
  asker: ScopeCaller,
  urls: string[],
): Promise<string[] | undefined> {
  if (!core.readsRealmOf) {
    return undefined;
  }
  let realms: string[] = [];
  for (let url of new Set(urls)) {
    let served = await core.readsRealmOf(url, asker);
    if (!served) {
      continue;
    }
    if (!served.read) {
      return undefined;
    }
    if (!realms.includes(served.realm)) {
      realms.push(served.realm);
    }
  }
  return realms;
}

export function newOperationScope(
  core: OperationCore,
  invocation: ScopeInvocation = {},
): OperationScope {
  let rows = new Map<string, Promise<InstanceOrError | undefined>>();
  let anonymousRequest =
    invocation.anonymousRequest ??
    new AnonymousRequest(actingUserResolver(core));
  let peekInstance = (url: URL) => {
    let cached = rows.get(url.href);
    if (!cached) {
      // Always with errors: an errored row is still a row, and the readers
      // that care about the difference check `type` themselves. Asking one
      // way keeps the memo to a single entry per URL.
      noteTargetRead(core);
      cached = core.indexQueryEngine.instance(url, { includeErrors: true });
      rows.set(url.href, cached);
    }
    return cached;
  };
  let scopeFor = (
    caller: ScopeCaller,
    coarseDeclined: CoarseDeclined,
    trace: GateTrace | undefined,
    seal: Error | undefined,
    advisory: boolean,
    route: PolicyRoute,
    erroredCardsByStoredType: boolean,
  ): OperationScope => ({
    peekInstance,
    caller,
    coarseDeclined,
    trace,
    seal,
    advisory,
    route,
    erroredCardsByStoredType,
    anonymousRequest,
    derive: (next) =>
      scopeFor(
        next.caller ?? caller,
        next.coarseDeclined ?? coarseDeclined,
        next.trace,
        next.seal ?? seal,
        next.advisory ?? advisory,
        next.route ?? route,
        next.erroredCardsByStoredType ?? erroredCardsByStoredType,
      ),
  });
  return scopeFor(
    invocation.caller ?? { kind: 'unattributed' },
    invocation.coarseDeclined ?? 'none',
    invocation.trace,
    invocation.seal,
    invocation.advisory ?? false,
    invocation.route ?? INTERNAL_ROUTE,
    invocation.erroredCardsByStoredType ?? false,
  );
}

// The def types, as the operation core distinguishes them.
//
// For an instance target the file/card line is drawn from the target URL, by
// the registered-extension test `urlNamesFile`, rather than from the entry's
// own `Definition.type`. The entry does say which family a type belongs to,
// but reaching it means a definition lookup, and an instance target's URL
// settles the question without one.
//
// Reading the extension is a commitment made before the index is consulted,
// which the card+json GET does not make — it asks for a card document first
// and falls back to file metadata only when there is none. The two agree
// because a card's *id* never carries a registered extension — ids are minted
// from a UUID — which is the same assumption the index query engine's own
// file/instance split rests on. The one path that does carry one is a card's
// `.json` source spelling, and that is classified as a file deliberately: it
// names the card's stored bytes rather than the card, and a `readSource` of it
// is what serves them.
//
// A `type` target has only its ref, so its kind comes from the entry. A file
// def named that way carries nothing in practice, which is correct rather than
// a gap: what a file has are reads and writes of one file's bytes, and every
// one of them needs an instance to reach.
type DefKind = 'card-def' | 'file-def' | 'field-def';

// Every behavior the runtime knows a name for, which is a different question
// from which of them a given target carries. Exhaustive over `BaseOperation`
// on purpose: a further built-in behavior has to be named here before any
// target can be asked for it.
const ALL_BASE_OPERATIONS: Readonly<Record<BaseOperation, true>> = {
  read: true,
  readSource: true,
  create: true,
  update: true,
  delete: true,
  query: true,
  transform: true,
  appendContainsMany: true,
  appendLine: true,
  explain: true,
  validate: true,
  callApi: true,
  readHistory: true,
  readAtRevision: true,
  dryRunRevert: true,
  revertHistory: true,
};

// Keyed by kind for the lookup dispatch actually does, but built from a table
// keyed by base operation so the compiler asks where a tenth behavior belongs
// rather than letting it default to "carried by nothing" — which reads as a
// 405 at invocation with nothing red anywhere.
const CARRIED_BY: Readonly<Record<BaseOperation, readonly DefKind[]>> = {
  read: ['card-def', 'file-def'],
  readSource: ['card-def', 'file-def'],
  create: ['card-def'],
  update: ['card-def', 'file-def'],
  delete: ['card-def'],
  query: ['card-def'],
  transform: ['card-def'],
  appendContainsMany: ['card-def'],
  appendLine: ['file-def'],
  // Carried by nothing on its own. See `DECLARATION_ONLY`.
  explain: [],
  validate: [],
  callApi: [],
  // Carried by no def kind: they run against a path in the realm, whatever
  // it holds or once held, which `RealmPath` names (see
  // `REALM_PATH_OPERATIONS`).
  readHistory: [],
  readAtRevision: [],
  dryRunRevert: [],
  revertHistory: [],
};

// The behaviors a target carries only under a name its type declares on
// them. Nothing implies one, so a target whose type declares none has no
// operation by that name, and asking for it is asking for an operation that
// does not exist. An explain and a validate are the two: each answers only on
// the card that declares it, a policy card, or for a validate the realm's
// config card too. A callApi is the third: only a card that declares a request
// has one to send.
const DECLARATION_ONLY: Readonly<Partial<Record<BaseOperation, true>>> =
  Object.assign(Object.create(null) as Partial<Record<BaseOperation, true>>, {
    explain: true,
    validate: true,
    callApi: true,
  });

const DECLARABLE_ON: Readonly<Partial<Record<BaseOperation, DefKind[]>>> = {
  explain: ['card-def'],
  validate: ['card-def'],
  callApi: ['card-def'],
};

function carriedBy(kind: DefKind): Partial<Record<BaseOperation, true>> {
  let carried: Partial<Record<BaseOperation, true>> = {};
  for (let base of Object.keys(CARRIED_BY) as BaseOperation[]) {
    if (CARRIED_BY[base].includes(kind)) {
      carried[base] = true;
    }
  }
  return carried;
}

const ALLOWED_BASE_OPERATIONS: Readonly<
  Record<DefKind, Partial<Record<BaseOperation, true>>>
> = {
  // Everything but the one behavior that appends a line of text: a card's
  // stored bytes are a JSON:API document, and a line appended to one leaves
  // behind a file that is no longer a card.
  'card-def': carriedBy('card-def'),
  // A file's metadata is derived from its bytes and read-only, so there is no
  // JSON:API mutation surface for anything to reach — and no field schema, so
  // no `containsMany` to append to. Its bytes are the representation a file is
  // for, though, and both writes here work on them: an `update` replaces the
  // content wholesale and an `appendLine` adds one line to the end of a text
  // file without reading what is already there.
  'file-def': carriedBy('file-def'),
  // A field's instances have no URL, so nothing is invocable on one. Field
  // data is reached through the operations of the card that contains it.
  'field-def': carriedBy('field-def'),
};

// The file-only behaviors an instance target carries whatever its URL is
// classified as.
//
// `defKindFor` classifies an instance target by its extension, and the
// registered-extension table does not name every stored file: a `.log`, a
// `.css`, a `.yml` holds bytes and serves them, and each classifies `card-def`.
// A `read` survives that because a card carries a read too and its executor
// falls back to the file-metadata document for exactly those paths. A
// file-only write has no such overlap, so it is admitted here and the
// discrimination is made where the answer is available: the executor, which
// reads whether the path holds a card's `.json` or plain bytes and already has
// to judge the content type to decide whether a line may be appended at all.
//
// Only an instance target, and only for what a URL can under-report. A type
// target's kind comes from its definition rather than from an extension, so
// nothing about it is uncertain, and there is no instance behind it for a
// stored-bytes write to reach.
const FILE_WRITES_ON_ANY_INSTANCE: Readonly<
  Partial<Record<BaseOperation, true>>
> = { appendLine: true };

function carries(
  target: OperationTarget,
  kind: DefKind,
  base: BaseOperation,
): boolean {
  if (own(ALLOWED_BASE_OPERATIONS[kind], base)) {
    return true;
  }
  if (own(DECLARABLE_ON, base)?.includes(kind)) {
    return true;
  }
  return (
    target.kind === 'instance' && own(FILE_WRITES_ON_ANY_INSTANCE, base) != null
  );
}

// Whether a type of this kind answers `name` with a built-in behavior when it
// declares nothing under that name: the behavior an instance of the type runs
// when a caller invokes the name on it.
export function carriesBuiltIn(kind: DefKind, name: string): boolean {
  return (
    isBaseOperation(name) && own(ALLOWED_BASE_OPERATIONS[kind], name) != null
  );
}

// The base operations that resolve without consulting a definition.
//
// A definition is consulted for two reasons — to find a declaration of the
// requested name, and to learn a type target's def kind — and a stored-bytes
// read needs neither. An instance target's kind comes from its URL, and
// nothing may declare one of these names, so there is nothing in a definition
// that could change the answer.
//
// What skipping the lookup buys is the lookup: a byte read is the hottest
// path the realm has, and resolving a definition for one costs a cache read
// that cannot affect the outcome — for a `.gts` it is a read of the file def
// its extension names. It also fixes the addressing before anything reads,
// which is what lets `runOperation` tell a path read from a card read by name
// alone.
//
// It is not what makes the answer correct. The ordinary path reaches the same
// built-in for an instance target whether or not a definition resolves, since
// `defKindFor` never consults one. What makes *skipping* safe is the name
// reservation: were a declaration able to take one of these names, resolving
// before the lookup would run the built-in in its place.
// A null-prototype record over the shared list, so a wire-supplied name is
// looked up the same prototype-safe way every other name on this path is.
const DEFINITION_FREE_OPERATIONS: Readonly<
  Partial<Record<BaseOperation, true>>
> = Object.assign(
  Object.create(null) as Partial<Record<BaseOperation, true>>,
  Object.fromEntries(
    DEFINITION_FREE_BASE_OPERATIONS.map((name) => [name, true]),
  ),
);

export function isBaseOperation(name: string): name is BaseOperation {
  return own(ALL_BASE_OPERATIONS, name) !== undefined;
}

function isDefinitionFreeOperation(name: string): name is BaseOperation {
  return own(DEFINITION_FREE_OPERATIONS, name) !== undefined;
}

// Read a record by a key that arrived over the wire. Every name-keyed lookup
// on this path goes through here: a plain object answers `toString` and
// `constructor` with something that is not an operation, and reading one of
// those as a declaration gets as far as dispatching on a `base` of
// `"undefined"`. The authoring API builds its own declaration records with a
// null prototype for this reason, but a lowered one has been through JSON and
// carries `Object.prototype` again.
function own<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined;
  }
  return record[key];
}

// Which built-in behavior `name` means for `target`, as the definition the
// executor works from, once the policy gate has admitted the invocation.
//
// A declaration wins over the built-in of the same name — that is how an
// author specializes `read` or rebinds `delete` onto `transform` — so the
// type's entry is consulted whichever name arrived. A type whose entry cannot
// be read is not fatal for a base name against an instance target: the card
// is in the index, the built-in behavior does not consult its definition, and
// refusing here would make a broken module's cards unreadable.
//
// A write the gate left anything for the write lock to decide is refused
// here: one it could only admit on a predicate, and one to a stored card,
// whose type the lock judges again from its bytes. A caller resolving through
// here holds no lock and carries no pending decision to one. A caller that
// does takes the decision from `resolveGatedOperation` instead.
//
// An invocation the gate grants in a scope that carries an archived realm's
// seal is refused with the seal, here and not before, so the invocation never
// runs and a caller the gate refuses is refused in the gate's own words.
export async function resolveOperation(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope = newOperationScope(core),
): Promise<OperationDefinition> {
  return admittedDefinition(
    await resolveGatedOperation(core, target, name, scope),
    target,
    name,
    scope,
  );
}

// Whether the operation resolves to a write on the target, which says which
// request would carry it: a write travels on a `POST`, which the ACL judges as
// a write, and everything else on a request it judges as a read. It is
// resolved as a caller the ACL allows would resolve it, so the gate doesn't
// decide what it is then asked to judge. An operation that does not resolve
// travels as a read would.
export async function resolvesToWrite(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope,
): Promise<boolean> {
  try {
    let { base } = await resolveOperation(
      core,
      target,
      name,
      scope.derive({ coarseDeclined: 'none' }),
    );
    return travelsAsWrite(base);
  } catch {
    return false;
  }
}

function sameTarget(a: OperationTarget, b: OperationTarget): boolean {
  return a.kind === 'instance'
    ? b.kind === 'instance' && a.url === b.url
    : b.kind === 'type' &&
        JSON.stringify(a.codeRef) === JSON.stringify(b.codeRef);
}

// The definition a gated operation runs, where the gate's decision lets it run
// with no write lock to decide anything more (see `resolveOperation`).
function admittedDefinition(
  { definition, decision }: GatedOperation,
  target: OperationTarget,
  name: string,
  scope: OperationScope,
): OperationDefinition {
  if (leavesToLock(decision)) {
    throw notPermitted(target, name);
  }
  if (decision.kind === 'granted' && scope.seal) {
    throw scope.seal;
  }
  return definition;
}

// Where a create's card will be stored, for the operation `definition`
// resolved to: the gate matches a grant's paths against it.
export type LandingFor = (
  definition: OperationDefinition,
) => Promise<CreateLanding | undefined>;

// Where a create asked about without its document lands: where `aim` sends
// it, or else in the directory its declaration names, or at the realm's root,
// under the type its declaration mints, or for the base create the type the
// question names. A capability check and an explain ask about a create this
// way.
export function rootLanding(
  core: OperationCore,
  target: OperationTarget,
  aim: Pick<
    CreatePlacementRequest,
    'directory' | 'creationPath' | 'mintIds'
  > = {},
): LandingFor {
  return async (definition) => {
    let type =
      definition.of ?? (target.kind === 'type' ? target.codeRef : undefined);
    return (await placeCreate(core, definition, { type, ...aim })).landing;
  };
}

// What a route knows about a create it is placing, before the operation it
// invokes has resolved.
export interface CreatePlacementRequest {
  // The type the new card adopts.
  type: CodeRef | undefined;
  lid?: string;
  // The directory the caller aimed the create at, such as the one a `POST`
  // was sent to. The realm's root, or none, is naming no directory.
  directory?: string;
  creationPath?: string;
  // Whether the batch mints its ids (see `CommitBatchOptions.mintIds`), which
  // is how the realm treats a caller who may not read it.
  mintIds?: boolean;
}

// Where the realm places a create, worked out once, so the gate judges the
// path the batch then stages the card at.
export interface CreatePlacement {
  // Where the card lands, as the gate matches a grant's paths against it.
  landing: CreateLanding | undefined;
  // The directory the batch entry stages the card under.
  directory: string | undefined;
  // Why the realm can't place the card: a declared directory its settings
  // don't let it use. The card is then placed nowhere (see `landingToGate`).
  refusal?: OperationFailure;
}

// The landing a route hands the gate for a create it placed. A caller who can
// read the realm is told a refused directory as the error naming the setting
// (ADR 038 §1.4), raised here rather than after the gate, since a card placed
// nowhere is outside every grant with paths and the gate would only say the
// create isn't permitted. A caller who can't read the realm is told that and
// no more, so for them the card is placed nowhere and the gate admits it only
// through a grant with no path limit. The route then throws the refusal.
export function landingToGate(
  placement: CreatePlacement,
  coarseDeclined: CoarseDeclined,
): CreateLanding | undefined {
  if (placement.refusal && coarseDeclined !== 'all') {
    throw placement.refusal;
  }
  return placement.landing;
}

// Where a create for `definition` stores its card (ADR 038 §1.4). A creation
// path names the file. Otherwise the card lands under its type's directory,
// in the directory the declaration names wherever the caller doesn't choose
// one: when they name no directory, and always when they may not read the
// realm. The declared directory comes from the realm's settings, read here
// once for both the landing and the directory the entry is staged under.
export async function placeCreate(
  core: OperationCore,
  definition: OperationDefinition,
  request: CreatePlacementRequest,
): Promise<CreatePlacement> {
  let { type, lid, creationPath, mintIds = false } = request;
  let directory = request.directory;
  let callerChooses = !mintIds && (directory ?? '') !== '';
  let declared =
    definition.directory && creationPath === undefined && !callerChooses
      ? {
          declaration: definition.directory,
          resolved: resolveDeclaredDirectory(
            definition.directory,
            await core.realmConfig(),
          ),
        }
      : undefined;
  // A setting that isn't a directory refuses the create rather than falling
  // back to the default, since the administrator meant another directory.
  if (declared && !declared.resolved.ok) {
    return {
      landing: undefined,
      directory,
      refusal: directoryRefusal(
        declared.declaration,
        declared.resolved.fromSetting,
        declared.resolved.message,
      ),
    };
  }
  if (declared?.resolved.ok) {
    directory = declared.resolved.directory;
  }
  let landing = !type
    ? undefined
    : createLanding(type, lid, directory, pathsFor(core), {
        mintIds,
        ...(creationPath === undefined ? {} : { creationPath }),
        allowCreationPath: definition.allowCreationPath === true,
      });
  // Nor does a declared directory where the realm ignores the card's file,
  // which would be stored and never indexed. The gate refuses a landing there
  // too, but the setting is what went wrong, so the refusal names it. Asked of
  // the file the card is stored at, as the gate asks (see `ignoresTarget`),
  // including where the realm picks the card's id.
  if (
    declared?.resolved.ok &&
    declared.resolved.directory !== '' &&
    landing &&
    (await ignoresTarget(core, landingTarget(landing)))
  ) {
    let { declaration, resolved } = declared;
    return {
      landing: undefined,
      directory,
      refusal: directoryRefusal(
        declaration,
        resolved.fromSetting,
        `${
          resolved.fromSetting
            ? `realm setting "${declaration.setting}" names "${resolved.source}"`
            : `this create declares "${resolved.source}" as its default directory`
        }, and a card created there is stored at a path the realm ignores, ` +
          `so it would never be indexed`,
      ),
    };
  }
  return { landing, directory };
}

function directoryRefusal(
  declared: DeclaredDirectory,
  fromSetting: boolean,
  detail: string,
): OperationFailure {
  return new OperationFailure({
    status: 400,
    code: 'invalid-params',
    title: 'Invalid directory',
    detail,
    ...(fromSetting ? { meta: { setting: declared.setting } } : {}),
  });
}

// An operation resolved for a target, with what the policy gate decided about
// invoking it.
export interface GatedOperation {
  definition: OperationDefinition;
  decision: GateDecision;
}

// `resolveOperation`, answering the gate's decision rather than acting on it.
//
// The gate is the last stage, after the operation is known to exist and to be
// carried by the target. It matches rules against the adoption chain the realm
// recorded for the target, never against a type the caller named: it is handed
// the target as resolution resolved it, and not the target itself.
//
// For a caller the ACL declined outright, every refusal the resolution itself
// makes is answered as the gate's. The resolution refuses for reasons that
// describe the target: no such operation on its type, a declaration that did
// not lower, a type that does not resolve. Answered as themselves, they would
// tell such a caller which cards exist and what their types declare, which is
// what the gate's refusal is written not to say. For the same reason such a
// caller's policy is loaded before the target resolves, so a policy the realm
// cannot load is answered the same way for every target.
//
// Every route that writes a card resolves its write here, under the name its
// verb carries out: a card+json `POST` is the card's `create`, a `PATCH` its
// `update` and a `DELETE` its `delete`, and a verbatim write of a card's
// document is its `create` or `update`, its removal its `delete`. So a write
// does what the target's type declares under that name for every caller, and
// how the caller was admitted decides only whether the gate judges them.
//
// `asFile` judges an instance target as the file stored at its URL rather than
// as whatever its extension names. A verbatim write sets it for a path that
// holds no card document: the extension table does not name every file a
// realm stores (a `.css`, a `.yml`), and a path it doesn't name would
// otherwise be judged as a card. The operations envelope and the capability
// check set it for an `update` of such a file through
// `storedFileUpdateOptions`, and explain sets it for one too, so each answers
// as the verbatim write that would carry the operation out.
//
// A route that writes a card sets `cardRoute`. The route answers with the card
// its write left, or carries out the bytes it was sent at the path it names,
// so it refuses a write name declared on a behavior that writes nothing, and
// an `update` or `delete` declared on a create, which leaves a new card rather
// than changing the one named. Either name is then carried out on the card or
// file the route names, so for a caller who may not read the realm, a path no
// grant covers is refused before the target's index row is read.
//
// `landing` says where a create's card will be stored, for the operation it
// resolved to, which the gate matches a grant's paths against. `loaded` is the
// realm's policy, where the caller already loaded it with `loadPolicyToGate`.
//
// `readOnly` says the call was cleared at read, as a batch sent as a `QUERY`
// is, so it can't carry out an operation that needs the realm's write
// permission whatever a grant says. So the gate evaluates no grant for such
// an operation once its definition resolves. For a caller the realm ACL
// declined outright, it is refused there with the gate's own refusal, so a
// write the policy grants, one it doesn't and one on a card that doesn't
// exist are all answered alike. A caller the ACL lets read the realm may know
// what it holds, so their write is left unjudged, as the ACL leaves the
// writes of a caller it admits, and the batch refuses it as a write in a
// read-only batch.
export interface GatedResolveOptions {
  asFile?: true;
  cardRoute?: true;
  landing?: LandingFor;
  loaded?: LoadedPolicy;
  readOnly?: true;
}

export async function resolveGatedOperation(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope = newOperationScope(core),
  opts: GatedResolveOptions = {},
): Promise<GatedOperation> {
  return await resolveAndGate(core, target, name, scope, opts);
}

// The members of a definition that describe an operation without changing
// what it does: how it is shown, whether it is deterministic, whether it reads
// its caller, and whether a policy may grant it.
const DESCRIPTIVE_MEMBERS = new Set<keyof OperationDefinition>([
  'base',
  'label',
  'optimistic',
  'deterministic',
  'readsActor',
  'nonGrantable',
]);

// Whether `definition`, which `name` resolved to, does exactly what the
// built-in behavior of that name does: it is the built-in itself, or a
// declaration that builds on it and adds nothing but description, as a
// declaration that only marks the operation non-grantable does.
//
// A route that writes a card carries out such a write along its own path,
// which is the built-in behavior with the route's own conventions: the
// card+json merge and side-loads, and the bytes a verbatim write is given.
// Any other definition is carried out as the operations envelope carries out
// an entry of that name.
export function performsBuiltIn(
  name: string,
  definition: OperationDefinition,
): boolean {
  return (
    definition.base === name &&
    (Object.keys(definition) as (keyof OperationDefinition)[]).every(
      (member) =>
        DESCRIPTIVE_MEMBERS.has(member) || definition[member] === undefined,
    )
  );
}

// Load the realm's policy for a caller the realm ACL declined outright, ahead
// of the gate's decision on `name`, which then counts the load as part of it.
// A load that fails is recorded as that decision.
export async function loadPolicyToGate(
  core: OperationCore,
  scope: OperationScope,
  name: string,
): Promise<LoadedPolicy> {
  let started = performance.now();
  try {
    return { ...(await loadPolicy(core)), started };
  } catch (e: unknown) {
    recordPolicyLoadFailure(core, scope, name, started, e);
    throw e;
  }
}

async function resolveAndGate(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope,
  // See `resolveGatedOperation`.
  opts: GatedResolveOptions = {},
): Promise<GatedOperation> {
  let refusal = (e: unknown): unknown =>
    scope.coarseDeclined === 'all' && isOperationFailure(e)
      ? notPermitted(target, name)
      : e;
  let loaded: LoadedPolicy | undefined = opts.loaded;
  if (scope.coarseDeclined === 'all') {
    // A target outside this realm is refused before the policy is consulted
    // at all. That refusal is arithmetic on the URL the caller sent, so it
    // says nothing about what the realm holds.
    try {
      assertInRealm(core, target);
    } catch (e: unknown) {
      throw refusal(e);
    }
    loaded ??= await loadPolicyToGate(core, scope, name);
    // Resolving the operation reads the target's index row, so an operation
    // no grant can admit at the target's path is refused first (ADR 038
    // §1.3). A grant is matched on the name the caller invokes, so a name no
    // grant names needs nothing resolved. Where the target is placed before
    // anything resolves, so do its paths. The gate makes the same checks once
    // the operation resolves, and makes them alone for an explain, after the
    // reads that let it report which rules match.
    if (loaded.policy && !scope.trace?.explains) {
      let named = grantsNaming(loaded.policy, name);
      let path = placedBeforeResolving(core, target, name, opts);
      if (named.length === 0) {
        scope.trace?.refused('no-grant');
        throw notPermitted(target, name);
      }
      if (
        path !== 'unplaced' &&
        !named.some((entry) => grantCoversPath(entry, path))
      ) {
        scope.trace?.refused('outside-paths');
        throw notPermitted(target, name);
      }
    }
  }
  let resolved: Awaited<ReturnType<typeof resolveUngated>>;
  try {
    resolved = await resolveUngated(core, target, name, scope);
  } catch (e: unknown) {
    if (isOperationFailure(e)) {
      scope.trace?.resolutionRefused(e);
    }
    throw refusal(e);
  }
  let { definition, typeDefinition, typeChain } = resolved;
  if (
    opts.readOnly &&
    scope.coarseDeclined !== 'none' &&
    travelsAsWrite(definition.base)
  ) {
    if (scope.coarseDeclined === 'all') {
      throw notPermitted(target, name);
    }
    return { definition, decision: { kind: 'coarse' } };
  }
  // A refusal the gate's own reads raise is told as resolution's are: a
  // definition that is not ready names the type a stored document adopts,
  // which a caller the ACL declined may not learn.
  let decision: Awaited<ReturnType<typeof gateOperation>>;
  try {
    decision = await gateOperation(
      core,
      subjectOf(
        target,
        typeChain,
        definition.base === 'create'
          ? await opts.landing?.(definition)
          : undefined,
        opts.asFile,
        name,
      ),
      name,
      definition,
      typeDefinition,
      scope,
      loaded,
    );
  } catch (e: unknown) {
    throw refusal(e);
  }
  if (
    decision.kind === GATE_REFUSED.kind ||
    decision.kind === GATE_MISSING.kind ||
    decision.kind === GATE_FAULTED.kind
  ) {
    throw gateRefusal(core, decision, target, name);
  }
  if (opts.cardRoute) {
    assertCardRouteWrite(target, name, definition);
  }
  return { definition, decision };
}

// Refuse a write name a card route can't carry out on the card or file it
// names (see `resolveGatedOperation`). The operations envelope carries it out.
function assertCardRouteWrite(
  target: OperationTarget,
  name: string,
  definition: OperationDefinition,
): void {
  let { base } = definition;
  let reason = !isWrite(base)
    ? 'which writes nothing'
    : name !== 'create' && base === 'create'
      ? 'which makes a new card rather than changing this one'
      : undefined;
  if (!reason) {
    return;
  }
  throw new OperationFailure({
    ...(target.kind === 'instance' ? { id: target.url } : {}),
    status: 405,
    code: 'operation-not-allowed',
    title: 'Operation not allowed',
    detail:
      `the card's type declares "${name}" on "${base}", ${reason}, so this ` +
      `request has no write to carry out; invoke "${name}" through ` +
      `/_operations`,
  });
}

// The target as the gate judges it. A card is judged by the row the index
// holds for its URL. A type is judged by the chain recorded on the entry its
// definition came from, read in the same lookup, so the gate holds the realm's
// answer about the type and never the caller's claim about it.
//
// A path whose extension names a file is handed over as one. A stored-bytes
// read is the only behavior the gate grants on a file, and what that read's
// bytes are is the gate's to settle from the bytes themselves: the path a
// card's own document sits at is spelled with an extension like any other.
function gateSubject(
  target: OperationTarget,
  typeChain: string[] | undefined,
  landing: CreateLanding | undefined,
): GateSubject {
  if (target.kind === 'type') {
    return typeChain
      ? { kind: 'type', types: typeChain, ...(landing ? { landing } : {}) }
      : { kind: 'unmatched' };
  }
  let url = parseTargetURL(target.url);
  if (!url) {
    return { kind: 'unmatched' };
  }
  return urlNamesFile(url)
    ? { kind: 'file', url }
    : { kind: 'card', url, ...(landing ? { landing } : {}) };
}

// Where the gate will place a target, worked out before the operation
// resolves, or `'unplaced'` where that waits on resolving it. A create is
// placed where its card lands, and any other operation at its target. Which
// one a name is depends on the base its declaration builds on, so a target is
// placed here only where that is known from the name: a card route's `update`
// and `delete`, which the route carries out on the card or file it names
// whatever they build on (see `resolveGatedOperation`), and a definition-free
// operation. A create's landing can depend on what its declaration mints, and
// a type target is resolved without reading any stored card, so leaving
// either unplaced costs no target read.
function placedBeforeResolving(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  opts: GatedResolveOptions,
): TargetPath | undefined | 'unplaced' {
  let atTarget =
    (opts.cardRoute && name !== 'create') ||
    isDefinitionFreeBaseOperation(name);
  if (!atTarget || target.kind === 'type') {
    return 'unplaced';
  }
  return targetPathOf(
    core,
    subjectOf(target, [], undefined, opts.asFile, name),
    name as BaseOperation,
  );
}

function subjectOf(
  target: OperationTarget,
  typeChain: string[] | undefined,
  landing: CreateLanding | undefined,
  asFile: true | undefined,
  name: string,
): GateSubject {
  // A history operation runs against a path, and is matched on `RealmPath`
  // whatever the path holds.
  if (isRealmPathOperation(name)) {
    let url =
      target.kind === 'instance' ? parseTargetURL(target.url) : undefined;
    return url ? { kind: 'path', url } : { kind: 'unmatched' };
  }
  return asFile && target.kind === 'instance'
    ? fileSubject(target.url)
    : gateSubject(target, typeChain, landing);
}

function fileSubject(url: string): GateSubject {
  let parsed = parseTargetURL(url);
  return parsed ? { kind: 'file', url: parsed } : { kind: 'unmatched' };
}

async function resolveUngated(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope,
): Promise<{
  definition: OperationDefinition;
  // The target type's own entry, where one resolved, and for a type target
  // the adoption chain recorded on it.
  typeDefinition?: Definition;
  typeChain?: string[];
  // Whether the name resolved to a declaration on the target's type rather
  // than to the built-in behavior of that name.
  declared?: true;
}> {
  assertInRealm(core, target);
  if (isDefinitionFreeOperation(name)) {
    // Before the lookup, not merely without it — see
    // `DEFINITION_FREE_OPERATIONS` for what that rests on. The kind still
    // decides whether the target carries the operation, so it comes from the
    // target alone, which is where an instance target's kind comes from
    // anyway.
    if (isRealmPathOperation(name)) {
      // A path in the realm, whatever it holds: a card's file, a file, a
      // directory, the realm's root, or a path that holds nothing now.
      if (target.kind !== 'instance') {
        throw notAllowed(target, name, undefined, name);
      }
      return { definition: { base: name, deterministic: true } };
    }
    let kind = definitionFreeKind(target);
    if (!kind || !own(ALLOWED_BASE_OPERATIONS[kind], name)) {
      throw notAllowed(target, name, kind, name);
    }
    return { definition: { base: name, deterministic: true } };
  }
  let typeEntry = await definitionFor(core, target, scope);
  let definition = typeEntry?.definition;
  let typeChain = typeEntry?.types;
  if (target.kind === 'type' && !definition) {
    // Nothing else can be said about a type nobody can resolve: whether it
    // carries the operation is a question about a definition that is not
    // there.
    throw new OperationFailure({
      status: 404,
      code: 'target-not-found',
      title: 'Unknown type',
      detail: `no definition for ${JSON.stringify(target.codeRef)} in realm ${target.realm}`,
    });
  }
  let kind = defKindFor(target, definition);
  let declared = own(definition?.operations, name);
  if (declared) {
    if (declared.invalid) {
      throw new OperationFailure({
        id: targetId(target),
        status: 422,
        code: 'invalid-operation',
        title: 'Invalid operation',
        detail:
          `operation "${name}" is declared but could not be lowered to a ` +
          `runnable form: ${describeIssues(declared)}`,
        meta: { issues: declared.issues ?? [] },
      });
    }
    if (own(DEFINITION_FREE_OPERATIONS, declared.base)) {
      // A declaration wins over the built-in of the same name, which is what
      // lets an author specialize `read` or rebind `delete` onto `transform`.
      // A definition-free behavior is the one thing that cannot be won that
      // way: it serves the bytes on disk, so there is no payload to reshape
      // and no stage to run, and dispatching a declared name to it would
      // answer under the author's name without doing what the author wrote.
      // The authoring decorator refuses such a declaration; this refuses one
      // that reached a stored definition regardless.
      throw new OperationFailure({
        id: targetId(target),
        status: 405,
        code: 'operation-not-allowed',
        title: 'Operation not allowed',
        detail:
          `operation "${name}" is declared on "${declared.base}", which is ` +
          `not a behavior a declaration may build on: a "${declared.base}" ` +
          `serves the bytes stored at the target's URL`,
      });
    }
    if (!carries(target, kind, declared.base)) {
      throw notAllowed(target, name, kind, declared.base);
    }
    return {
      definition: declared,
      typeDefinition: definition,
      typeChain,
      declared: true,
    };
  }
  if (!isBaseOperation(name) || own(DECLARATION_ONLY, name)) {
    throw new UnknownOperationFailure(
      {
        id: targetId(target),
        status: 404,
        code: 'unknown-operation',
        title: 'Unknown operation',
        detail: `there is no operation named "${name}" on ${describeTarget(target)}`,
      },
      target,
      [
        ...new Set([
          ...Object.entries(definition?.operations ?? {})
            .filter(
              ([, declaredOne]) =>
                !declaredOne.invalid &&
                runsInBatchOn(target, declaredOne.base, declaredOne.of),
            )
            .map(([declaredName]) => declaredName),
          ...(Object.keys(ALLOWED_BASE_OPERATIONS[kind]) as BaseOperation[])
            .filter(
              (builtIn) =>
                !own(DECLARATION_ONLY, builtIn) &&
                runsInBatchOn(target, builtIn, undefined),
            )
            .map(String),
        ]),
      ],
    );
  }
  if (!carries(target, kind, name)) {
    throw notAllowed(target, name, kind, name);
  }
  // The built-in behavior, undeclared. It has no program and no params, and
  // its result is fixed by the behavior itself, so it is deterministic by
  // construction.
  return {
    definition: { base: name, deterministic: true },
    ...(definition ? { typeDefinition: definition, typeChain } : {}),
  };
}

// What a `read` of this target would answer with, and whether it may be
// answered without running it — both asked before anything is read.
//
// The card+json `GET` has to know this before it answers, because a projected
// body is not the representation its validator describes: the ETag is built
// from the index row, and a row says nothing about which projection a type
// declares — so a card whose type gains an `output` keeps the validator it had
// and a conditional request would be answered 304 with the unprojected body
// still in the client's cache. The handler therefore asks here, ahead of its
// own conditional fast path, rather than learning it from the assembly.
//
// It costs the definition lookup the assembly would have made anyway; the row
// peek is shared with the caller's through `scope`.
//
// Only `plain` may be answered from the validator, and the other two answers
// are the two ways a read stops being answerable that way.
//
// `staged` covers a read carrying either stage, not only a projecting one. An
// `input` changes no byte of the document — a read serves the target's indexed
// view and ignores its payload — but it can *refuse*: the program can fail,
// the `params` check runs against what it produced, and a stage that reads
// `actor()` turns an anonymous request away. A 304 answers as though none of
// that happened.
//
// `unresolved` is a target whose read cannot be resolved at all — a
// declaration lowering flagged invalid. It has a refusal coming, and reporting
// it as plain would hand a caller holding a validator a 304 for a card the
// full request refuses.
//
// Both send the request down the assembling path, which has the whole request
// in hand and answers what is actually true of it. Neither says anything about
// the *body*: whether it was projected is reported by the assembly, since only
// the `output` stage decides that.
export type ReadShape = 'plain' | 'staged' | 'unresolved';

// What a `read` of this target would answer with, settled from its definition
// alone. Both members are facts about the type rather than about the request,
// which is what lets one answer be remembered across requests.
export interface ReadPlan {
  shape: ReadShape;
  // The link strategy the type's `read` declares, `full` where it declares
  // none. The same hazard `shape` exists for applies to it: an ETag is built
  // from the index row, and a row says nothing about how much of the link
  // graph a type's declaration carries — so a caller building a validator
  // ahead of the assembly folds this in, or a card whose type narrows its
  // strategy keeps the validator it had and a conditional request is answered
  // 304 with the wider body still in the client's cache.
  links: LinkStrategy;
  // The prerendered formats the type's `read` serves data-only, none where it
  // declares none. Reads rooted at the card that serve its prerendered HTML
  // without running the read — the single-card HTML read and the host-mode
  // page — withhold these, so the declaration holds on every route a card's
  // markup leaves the realm by, and not only on the ones that run the read.
  unshareableFormats: PrerenderedHtmlFormat[];
}

export async function readPlan(
  core: OperationCore,
  url: URL,
  scope: OperationScope = newOperationScope(core),
  // Answers already reached, held by the caller across requests. The
  // definition lookup behind this is a database read, and it lands on the two
  // paths that exist to answer without one — so a caller that can say when the
  // answer may have changed should hand one in. See `#readPlanByURL`.
  memo?: Map<string, ReadPlan>,
): Promise<ReadPlan> {
  let remembered = memo?.get(url.href);
  if (remembered) {
    return remembered;
  }
  let { plan, rememberable } = await resolveReadPlan(core, url, scope);
  if (rememberable) {
    memo?.set(url.href, plan);
  }
  return plan;
}

// A read plan, and whether it holds until this realm's index next changes —
// the event the caller's memo is cleared on.
//
// It does not when the plan could read differently on the next ask with this
// realm's index standing still: a read with findings against it, which the
// author is presumably mid-way through fixing; a type entry that could not be
// read; a path the realm holds no row for, which every path a caller names
// would otherwise take a memo entry for; and a type declared in another
// realm's module, whose declaration can change without this realm's index
// moving at all.
async function resolveReadPlan(
  core: OperationCore,
  url: URL,
  scope: OperationScope,
): Promise<{ plan: ReadPlan; rememberable: boolean }> {
  let resolved: Awaited<ReturnType<typeof resolveUngated>>;
  try {
    // Unattributed whatever the caller's scope says: this asks what kind of
    // read the target has, not whether anyone may run it. A request that goes
    // on to assemble is resolved again with its caller, but the two fast paths
    // this answer opens — the conditional 304 and the shared response cache —
    // are served without that second resolution, so nothing that judges the
    // caller runs on them. The cross-request memo in `readPlan` is keyed by
    // URL alone, which is sound only while this question stays caller-less.
    // For the same reason the policy gate never runs here, and a caller the
    // realm ACL declined is kept off both fast paths by the handler.
    resolved = await resolveUngated(
      core,
      { kind: 'instance', url: url.href },
      'read',
      scope.derive({
        caller: { kind: 'unattributed' },
        coarseDeclined: 'none',
      }),
    );
  } catch {
    // Nothing is known about the read, including how much of the link graph it
    // would carry, so the widest strategy is reported — which is the one that
    // keeps the caller off every fast path it could take with a narrower
    // answer. The refusal this read has coming is what the request gets.
    //
    // Every format is reported data-only, for the opposite reason: the routes
    // that read this serve markup without running the read, so no refusal
    // follows to stand in for a declaration nobody could read, and a
    // withholding the realm cannot interpret is not a reason to serve more.
    return {
      plan: {
        shape: 'unresolved',
        links: 'full',
        unshareableFormats: [...PRERENDERED_HTML_FORMATS],
      },
      rememberable: false,
    };
  }
  let { definition, typeDefinition, declared } = resolved;
  // A type entry that resolved answers the `html` question itself, whether or
  // not it declares a `read`. Without one the read resolved to the built-in
  // behavior, which says nothing about what the card's type withholds: the
  // row may be errored, or its type's entry unreadable, and either still
  // serves the markup an earlier render left.
  let html = typeDefinition
    ? htmlAnswer(core, declared ? definition : undefined, typeDefinition)
    : await htmlDeclarationOf(core, url, scope);
  return {
    plan: {
      shape: hasTransforms(definition) ? 'staged' : 'plain',
      // Read the same way the executor reads it, so the validator this answer
      // is folded into names the shape the body will actually take.
      links: readLinkStrategyOf(definition.links),
      unshareableFormats: html.unshareableFormats,
    },
    rememberable: html.rememberable,
  };
}

// The prerendered formats reads rooted at a card serve data-only, and whether
// that answer holds until this realm's index next changes.
export interface HtmlDeclarationAnswer {
  unshareableFormats: PrerenderedHtmlFormat[];
  rememberable: boolean;
}

// What the `read` a card's type declares withholds, read off the row the realm
// holds for the card, healthy or errored.
//
// An errored row still names its type — on the document its last good visit
// left, or in the adoption chain the realm recorded — and it still serves the
// markup an earlier render left, so its type's declaration governs that markup
// as it would a healthy card's. A path the realm holds no row for serves no
// markup, so it withholds nothing.
//
// What the realm cannot read withholds every format: a row that names no type,
// a type whose entry does not resolve, a `read` declaration lowering flagged.
// A withholding the realm cannot interpret is not a reason to serve more.
export async function htmlDeclarationOf(
  core: OperationCore,
  url: URL,
  scope: OperationScope,
): Promise<HtmlDeclarationAnswer> {
  let codeRef: CodeRef | undefined;
  if (urlNamesFile(url)) {
    if (!(await core.indexQueryEngine.file(url))) {
      return { unshareableFormats: [], rememberable: false };
    }
    codeRef = core.fileDefCodeRef(url);
  } else {
    let row = await scope.peekInstance(url);
    if (!row) {
      return { unshareableFormats: [], rememberable: false };
    }
    codeRef =
      row.instance?.meta?.adoptsFrom ??
      (row.type === 'instance-error'
        ? codeRefFromInternalKey(row.types?.[0])
        : undefined);
  }
  let resolved = codeRef ? core.resolveCodeRef(codeRef, url) : undefined;
  let typeDefinition: Definition | undefined;
  if (resolved) {
    typeDefinition = await unresolvableAsUndefined(() =>
      core.definitionLookup.lookupDefinition(resolved),
    );
  }
  if (!typeDefinition) {
    return {
      unshareableFormats: [...PRERENDERED_HTML_FORMATS],
      rememberable: false,
    };
  }
  return htmlAnswer(
    core,
    own(typeDefinition.operations, 'read'),
    typeDefinition,
  );
}

function htmlAnswer(
  core: OperationCore,
  read: OperationDefinition | undefined,
  typeDefinition: Definition,
): HtmlDeclarationAnswer {
  if (read?.invalid) {
    return {
      unshareableFormats: [...PRERENDERED_HTML_FORMATS],
      rememberable: false,
    };
  }
  return {
    unshareableFormats: unshareableFormatsOf(read?.html),
    rememberable: declaredWhereTheIndexMoves(core, typeDefinition.codeRef),
  };
}

// Whether a change to the module declaring this type moves this realm's index,
// which is what clears a memo of what the type declares. A module of this
// realm's own does. The base realm's modules change only with a deploy, which
// starts every realm afresh. A module of any other realm changes on that
// realm's schedule, and invalidates that realm's cards alone.
function declaredWhereTheIndexMoves(
  core: OperationCore,
  codeRef: CodeRef,
): boolean {
  if (!isResolvedCodeRef(codeRef)) {
    return false;
  }
  let module = codeRef.module;
  return (
    module.startsWith(core.realmURL) ||
    module.startsWith(baseRealm.url) ||
    module.startsWith(BASE_REALM_PREFIX)
  );
}

// The registered prefix the base realm's modules are spelled with.
const BASE_REALM_PREFIX = '@cardstack/base/';

export async function runOperation(
  core: OperationCore,
  request: OperationRequest,
  opts: RunOperationOptions = {},
): Promise<OperationResult> {
  // A definition-free name is a read of stored bytes, which addresses a path
  // rather than a card — so the realm root stays the realm root rather than
  // resolving to the index card. Reading the addressing off the name is sound
  // for the same reason answering it without a definition is: no declaration
  // can take one of these names, so the name settles which behavior this is
  // before anything is read.
  let target = canonicalizeTarget(core, request.target, {
    rootNamesIndexCard: !isDefinitionFreeOperation(request.name),
    keepsDirectory: isRealmPathOperation(request.name),
  });
  let canonical: OperationRequest =
    target === request.target ? request : { ...request, target };
  let scope = newOperationScope(core, {
    caller: scopeCallerFor(canonical.actor),
    ...(canonical.coarseDeclined ? { coarseDeclined: 'all' as const } : {}),
    ...(canonical.seal ? { seal: canonical.seal } : {}),
    ...(canonical.route ? { route: canonical.route } : {}),
    ...(opts.anonymousRequest
      ? { anonymousRequest: opts.anonymousRequest }
      : {}),
  });
  // A decision made in the same request is reused only for the target it was
  // made about. The envelope canonicalizes the realm root to its index card for
  // every name, and a stored-bytes read here keeps the root, so the two can
  // differ.
  let gated =
    opts.gated && sameTarget(target, request.target)
      ? opts.gated
      : await resolveGatedOperation(core, target, canonical.name, scope);
  let definition = admittedDefinition(gated, target, canonical.name, scope);
  // The four stages of an invocation, in the one order they run: the `input`
  // transform over the payload, the `params` check against what it produced,
  // the behavior, and the `output` transform over its result. The check runs
  // against the input's result rather than the caller's payload because that
  // is what lets an `input` supply a declared param the caller left out.
  //
  // Both stages are here rather than inside an executor so that adding a
  // behavior cannot quietly add one that ignores them — an operation whose
  // `output` was skipped answers with more than its author said it would,
  // which is the one failure a projection must not have.
  refuseAnonymousActor(canonical, definition);
  if (definition.input) {
    canonical = {
      ...canonical,
      params: await runInputTransform(
        definition,
        canonical.params ?? {},
        transformContext(core, canonical),
      ),
    };
  }
  validateParams(canonical, definition);
  let result = await runBaseOperation(
    core,
    canonical,
    definition,
    { ...opts, gated },
    scope,
  );
  return await projectResult(core, canonical, definition, result);
}

// A stage that reads `actor()` cannot run for a request that authenticated
// nobody, which a realm anyone may read allows. Refused before the behavior
// runs, and answered 401 rather than letting the program fail on the missing
// slot: credentials would change the outcome, and that is what a 401 says and
// a 500 does not. Read off the definition, where lowering recorded it, so the
// answer does not depend on reaching the program text.
function refuseAnonymousActor(
  request: OperationRequest,
  definition: OperationDefinition,
): void {
  if (!hasTransforms(definition) || !definition.readsActor || request.actor) {
    return;
  }
  throw new OperationFailure({
    id: targetId(request.target),
    status: 401,
    code: 'actor-required',
    title: 'Operation needs an identity',
    detail:
      `operation "${request.name}" reads the invoking actor, and this ` +
      `request authenticated nobody`,
  });
}

function transformContext(
  core: OperationCore,
  request: OperationRequest,
): TransformContext {
  return {
    name: request.name,
    realmConfig: () => core.realmConfig(),
    ...(request.actor ? { actor: request.actor } : {}),
    ...(request.params ? { params: request.params } : {}),
    ...(request.target.kind === 'instance' ? { id: request.target.url } : {}),
  };
}

// The `output` stage over what the behavior answered.
//
// The behaviors that reach this carrying an `output` are a read and a callApi
// — `readSource` is resolved without a declaration, a `query` is refused
// before it runs, an explain and a validate refuse an `output` where they are
// lowered, and the writes are the coordinator's. So the arms are the two read
// shapes and a callApi's response. A headers-only read projects nothing and
// says that the full read would, because a `HEAD` states the headers a `GET`
// would send and a projected body is not cacheable the way an unprojected one
// is.
async function projectResult(
  core: OperationCore,
  request: OperationRequest,
  definition: OperationDefinition,
  result: OperationResult,
): Promise<OperationResult> {
  if (!definition.output) {
    return result;
  }
  if (isHeadResult(result)) {
    return { ...result, projected: true };
  }
  // A callApi's `output` maps the vendor's response — status, headers and
  // body — to what the card wants back. The answer sits in the batch's
  // results by itself, where a list reads as a group's answers and `null` as
  // a removal, so the projection has to be an object.
  if (isCallApiResult(result)) {
    let projection = await runOutputTransform(
      definition,
      result.callApi,
      transformContext(core, request),
    );
    if (
      typeof projection !== 'object' ||
      projection === null ||
      Array.isArray(projection)
    ) {
      throw new OperationFailure({
        id: targetId(request.target),
        status: 400,
        code: 'invalid-params',
        title: 'Cannot run transform',
        detail:
          `the \`output\` stage of operation "${request.name}" maps a ` +
          `response, which answers as an object, and this program produced ` +
          `something else`,
        meta: { operation: request.name, stage: 'output' },
      });
    }
    return { callApi: projection };
  }
  if (isDocumentResult(result)) {
    let projection = await runOutputTransform(
      definition,
      result.document,
      transformContext(core, request),
    );
    return {
      ...result,
      projected: true,
      document: asDocument(request, projection),
    };
  }
  throw new OperationFailure({
    id: targetId(request.target),
    status: 500,
    code: 'internal-error',
    title: 'Unprojectable result',
    detail:
      `operation "${request.name}" declares an \`output\`, and the ` +
      `"${definition.base}" behavior answered with something a projection ` +
      `has no defined meaning over`,
  });
}

// A read answers with a JSON:API document, and a projection of one has to
// remain one: the card+json response it is served in carries a `data` member
// and every client reads it. Held to the shape, not to the contents — what an
// author leaves out below `data` is the whole point of projecting.
function asDocument(
  request: OperationRequest,
  projection: unknown,
): SingleCardDocument | SingleFileMetaDocument {
  if (
    typeof projection !== 'object' ||
    projection === null ||
    Array.isArray(projection) ||
    typeof (projection as { data?: unknown }).data !== 'object' ||
    (projection as { data?: unknown }).data === null ||
    Array.isArray((projection as { data?: unknown }).data)
  ) {
    throw new OperationFailure({
      id: targetId(request.target),
      status: 400,
      code: 'invalid-params',
      title: 'Cannot run transform',
      detail:
        `the \`output\` stage of operation "${request.name}" projects a read, ` +
        `which answers a JSON:API document, and this program produced ` +
        `something with no \`data\` member`,
      meta: { operation: request.name, stage: 'output' },
    });
  }
  return projection as SingleCardDocument | SingleFileMetaDocument;
}

async function runBaseOperation(
  core: OperationCore,
  canonical: OperationRequest,
  definition: OperationDefinition,
  opts: RunOperationOptions,
  scope: OperationScope,
): Promise<OperationResult> {
  switch (definition.base) {
    case 'read':
      return await readOperation(core, canonical, definition, opts, scope);
    case 'readSource':
      // No definition and no scope: the operation is resolved without either,
      // and an executor that peeked a row would put back the index read
      // resolving it definition-free just took out.
      return await readSourceOperation(core, canonical, opts);
    case 'readHistory':
      return await readHistoryOperation(core, canonical, opts.gated?.decision);
    case 'readAtRevision':
      return await readAtRevisionOperation(
        core,
        canonical,
        opts.gated?.decision,
      );
    case 'dryRunRevert':
      return await dryRunRevertOperation(core, canonical, opts.gated?.decision);
    case 'revertHistory':
      return await revertHistoryOperation(
        core,
        canonical,
        opts.gated?.decision,
        opts.writeContext,
        opts.policyAudit,
      );
    case 'explain':
      return await explainOperation(core, canonical);
    case 'validate':
      return await validateOperation(core, canonical);
    case 'callApi':
      return await callApiOperation(canonical, definition, {
        realmURL: core.realmURL,
        duringPrerender: opts.duringPrerender ?? false,
        mode: opts.callApiMode ?? 'interactive',
        ...(opts.automationRunId ? { runId: opts.automationRunId } : {}),
        ...(opts.callApiRunMeter ? { runMeter: opts.callApiRunMeter } : {}),
        sender: core.callApi,
        ...(opts.callApiAnonymous ? { anonymous: opts.callApiAnonymous } : {}),
        type: () => resolvedTypeOf(core, canonical.target, scope),
        ...(canonical.target.kind === 'instance'
          ? {
              instance: () =>
                indexedInstance(
                  core,
                  new URL((canonical.target as { url: string }).url),
                ),
            }
          : {}),
        realmConfig: () => core.realmConfig(),
      });
    case 'query':
      // A declared query is a saved search, invoked by naming it in a request
      // to `_search` or `_federated-search`. The realm resolves it there, from
      // its own definition of the type, and the search engine plans and
      // executes the query it resolves to; nothing in an operation batch runs
      // one. Reaching this with a perfectly valid declaration means the caller
      // used the wrong entry point, so it is theirs to correct rather than a
      // fault to page someone about.
      throw new OperationFailure({
        id: targetId(canonical.target),
        status: 400,
        code: 'wrong-entry-point',
        title: 'Operation not executable here',
        detail:
          `operation "${canonical.name}" is a query; name it in a request ` +
          `to _search or _federated-search, which runs it on the search engine`,
      });
    case 'create':
    case 'update':
    case 'delete':
    case 'transform':
    case 'appendContainsMany':
    case 'appendLine':
      throw new OperationFailure({
        id: targetId(canonical.target),
        status: 501,
        code: 'internal-error',
        title: 'Operation not implemented',
        detail: `no executor for base operation "${definition.base}"`,
      });
    default:
      // Unreachable while `base` holds a base-operation name, which the
      // allow-table check above already required. Present because falling off
      // an exhaustive switch returns `undefined`, which is not an
      // `OperationResult` and which every result guard quietly reports false
      // for — a wrong answer is worse than a refusal.
      throw new OperationFailure({
        id: targetId(canonical.target),
        status: 500,
        code: 'internal-error',
        title: 'Unknown base operation',
        detail: `operation "${canonical.name}" names a base operation the core does not implement`,
      });
  }
}

// The payload has to satisfy the schema the definition declares before any
// behavior runs on it. A declared param with no value is the caller's mistake,
// and finding out inside an executor means finding out after work has started.
//
// Exported because the behaviors that write never reach `runOperation` — a
// batch stages them through the coordinator instead — and the check has to run
// on that path too. It cannot be left to the executors: they read the payload
// differently enough that some would never notice, and a `delete` reads none
// at all, so a declaration requiring one would be carried out over a card the
// caller had not said enough to remove.
export function assertParamsSupplied(
  definition: OperationDefinition,
  params: Record<string, unknown> | undefined,
  // What the refusal names: the operation as it was invoked, and the target
  // where there is one. Taken as data rather than as a request, since the two
  // callers hold the same facts in different shapes.
  invocation: { name: string; id?: string },
): void {
  for (let key of Object.keys(definition.params ?? {})) {
    if (own(params, key) === undefined) {
      throw new OperationFailure({
        ...(invocation.id ? { id: invocation.id } : {}),
        status: 400,
        code: 'invalid-params',
        title: 'Invalid params',
        detail: `operation "${invocation.name}" requires a value for params("${key}")`,
      });
    }
  }
}

function validateParams(
  request: OperationRequest,
  definition: OperationDefinition,
): void {
  let id = targetId(request.target);
  assertParamsSupplied(definition, request.params, {
    name: request.name,
    ...(id ? { id } : {}),
  });
}

// One `RealmPaths` per core. It is derived entirely from the realm URL, which
// does not change over a core's life, so rebuilding it on every operation
// would be pure waste on the hottest path the realm has.
const pathsByCore = new WeakMap<OperationCore, RealmPaths>();

export function pathsFor(core: OperationCore): RealmPaths {
  let paths = pathsByCore.get(core);
  if (!paths) {
    paths = new RealmPaths(new URL(core.realmURL));
    pathsByCore.set(core, paths);
  }
  return paths;
}

// The target as this realm addresses it. A card can be named with a trailing
// slash, a query string or a fragment, and the realm root names the realm's
// index card — none of those are a different card, and every one of them has to
// resolve to the same thing before anything reads it. A `.json` path is the
// exception and is left as written; see below.
//
// This runs once, in `runOperation`, and everything downstream sees the result:
// dispatch resolves the type from it, the row memo is keyed on it, and the
// executor reads it. Canonicalizing in only one of those places is worse than
// canonicalizing in none, because the two then disagree about which card the
// request names — the type is resolved for one card and the document assembled
// for another.
//
// Idempotent, and deliberately tolerant: a URL that does not parse, or that
// belongs to another realm, is returned untouched so the refusal for it comes
// from the code that has something to say about it.
export interface CanonicalizeOptions {
  // Whether the realm root names the realm's index card. It does for a read of
  // a card, which is what makes the root readable at all. It does not for a
  // read of stored bytes, which addresses a path: the root is the realm's
  // directory, so resolving it to `index` there would serve whatever file
  // happens to carry that bare name in answer to a request for a directory.
  // Defaults to true — a caller addressing paths says so.
  rootNamesIndexCard?: boolean;
  // Whether a URL ending in `/` keeps it, naming a directory rather than the
  // card or file of that name. A history operation reads a path, and a
  // directory's history is everything under it. Defaults to false.
  keepsDirectory?: boolean;
}

export function canonicalizeTarget(
  core: OperationCore,
  target: OperationTarget,
  opts: CanonicalizeOptions = {},
): OperationTarget {
  if (target.kind !== 'instance') {
    return target;
  }
  let url = parseTargetURL(target.url);
  if (!url) {
    return target;
  }
  let paths = pathsFor(core);
  let localPath: LocalPath;
  try {
    localPath = paths.local(url);
  } catch {
    return target;
  }
  if (localPath === '' && (opts.rootNamesIndexCard ?? true)) {
    localPath = 'index' as LocalPath;
  }
  // A `.json` path is deliberately left alone. It names a card's stored source
  // rather than the card, and the stored bytes of an instance are a different
  // read from the instance itself — the `readSource` this spelling routes to.
  // Resolving it to the card instead would answer a question nobody asked, and
  // would be the one spelling where the extension test and the rest of the
  // core disagreed.
  //
  // Everything else here is common to both addressings: a trailing slash, a
  // query string and a fragment all name the thing they hang off, whether that
  // thing is a card or a file.
  let canonical = (
    opts.keepsDirectory && localPath !== '' && url.pathname.endsWith('/')
      ? paths.directoryURL(localPath)
      : paths.fileURL(localPath)
  ).href;
  return canonical === target.url
    ? target
    : { kind: 'instance', url: canonical };
}

// The local path a target addresses within this core's realm. A target outside
// it is not this core's to serve, and says so as a missing target rather than
// as an internal failure.
export function localPathFor(core: OperationCore, url: URL): LocalPath {
  try {
    return pathsFor(core).local(url);
  } catch {
    throw new OperationFailure({
      id: url.href,
      status: 404,
      code: 'target-not-found',
      title: 'Not found',
      detail: `realm ${core.realmURL} does not contain ${url.href}`,
    });
  }
}

export type StoredAs = 'card' | 'file';

// What an instance target is, as a verbatim write judges it, or `undefined`
// where nothing is stored for it. A path whose extension names a file def is a
// file where its bytes are stored. Any other path is a card where the index
// holds a row for it, a row recording that it failed to index included, and
// otherwise the file stored there: the extension table does not name every
// file a realm stores (module source in `.js`, a `.css`), and a card id
// carrying a dot is the card it names. A target outside the realm is nothing.
//
// The row is read first, so a card costs the row read alone, which a `scope`
// memoizes for the gate's own read of it. The stored bytes are opened only
// for a path no row holds, and the open counts as a target read.
export async function storedAs(
  core: OperationCore,
  target: OperationTarget & { kind: 'instance' },
  scope?: OperationScope,
): Promise<StoredAs | undefined> {
  let url = parseTargetURL(target.url);
  if (!url || !pathsFor(core).inRealm(url)) {
    return undefined;
  }
  if (!urlNamesFile(url)) {
    let row = await (scope
      ? scope.peekInstance(url)
      : core.indexQueryEngine.instance(url, { includeErrors: true }));
    if (row) {
      return 'card';
    }
  }
  noteTargetRead(core);
  let file: OperationStoredFile | undefined;
  try {
    file = await core.openStoredFile(pathsFor(core).local(url));
  } catch {
    return undefined;
  }
  return file ? 'file' : undefined;
}

// Whether the gate's answer about an `update` of `target` turns on what is
// stored there: a target in the realm whose extension names no file def. The
// gate judges a path whose extension does name one as a file already (see
// `gateSubject`), and every other operation answers alike for a file and for
// a card with no row, so only such an `update` is judged `asFile` where the
// path holds a file (see `updatesStoredFile`).
export function updateTurnsOnStoredFile(
  core: OperationCore,
  target: OperationTarget,
): target is OperationTarget & { kind: 'instance' } {
  if (target.kind !== 'instance') {
    return false;
  }
  let url = parseTargetURL(target.url);
  return url !== undefined && pathsFor(core).inRealm(url) && !urlNamesFile(url);
}

// Whether an `update` of `target` is judged `asFile`, as the verbatim write
// routes that carry it out judge it (see `resolveGatedOperation`). For a caller
// whose writes the policy judges, `loaded` is the policy the gate decides on:
// a realm with no policy, or an update no grant covers at the target's path,
// as the file or as the card's `.json`, is refused by the gate before anything
// is read (ADR 038 §1.3), so nothing is read here either.
export async function updatesStoredFile(
  core: OperationCore,
  target: OperationTarget & { kind: 'instance' },
  scope: OperationScope,
  loaded?: LoadedPolicy,
): Promise<boolean> {
  if (loaded) {
    if (!loaded.policy) {
      return false;
    }
    let named = grantsNaming(loaded.policy, 'update');
    let paths = [
      targetPathOf(core, fileSubject(target.url), 'update'),
      targetPathOf(core, gateSubject(target, [], undefined), 'update'),
    ];
    if (
      !named.some((entry) => paths.some((path) => grantCoversPath(entry, path)))
    ) {
      return false;
    }
  }
  return (await storedAs(core, target, scope)) === 'file';
}

// The options under which `name` on `target` is resolved where an `update` of
// a file is judged as the file stored at its URL, as the verbatim write routes
// that carry it out judge it, whatever its extension names (see
// `updatesStoredFile`). For a caller whose writes the policy judges, the
// policy the gate decides on is loaded first and returned for the gate to
// decide on, so an update no grant covers at the path reads nothing stored
// there. Anything else resolves with neither option.
export async function storedFileUpdateOptions(
  core: OperationCore,
  target: OperationTarget,
  name: string,
  scope: OperationScope,
): Promise<Pick<GatedResolveOptions, 'asFile' | 'loaded'>> {
  if (name !== 'update' || !updateTurnsOnStoredFile(core, target)) {
    return {};
  }
  let loaded =
    scope.coarseDeclined === 'none'
      ? undefined
      : await loadPolicyToGate(core, scope, name);
  let asFile = await updatesStoredFile(core, target, scope, loaded);
  return {
    ...(asFile ? { asFile: true as const } : {}),
    ...(loaded ? { loaded } : {}),
  };
}

// Where a history operation's target is in the realm: `''` for the realm's
// root, a directory with its trailing `/` where its URL ends in one, a file
// by its path, and a card by its stored `.json`. A card is named by its id,
// which carries no file extension, so an id resolves to its file without the
// index, and a deleted card's id resolves as a live one's does.
export function realmPathOf(
  core: OperationCore,
  url: URL,
): { path: string; directory: boolean } {
  let local = localPathFor(core, url);
  if (local === '') {
    return { path: '', directory: true };
  }
  if (url.pathname.endsWith('/')) {
    return { path: `${local}/`, directory: true };
  }
  // A path whose last segment has no extension at all is a card's id. One
  // with an extension the realm doesn't register, such as `styles.css`, is a
  // file. A card id that carries a dot is named by its `.json`.
  let name = local.slice(local.lastIndexOf('/') + 1);
  return {
    path: urlNamesFile(url) || name.includes('.') ? local : `${local}.json`,
    directory: false,
  };
}

export function instanceTargetURL(request: OperationRequest): URL {
  let { target } = request;
  if (target.kind !== 'instance') {
    throw new OperationFailure({
      status: 400,
      code: 'invalid-params',
      title: 'Invalid target',
      detail: `operation "${request.name}" runs against an existing card, so it needs an instance target`,
    });
  }
  try {
    return new URL(target.url);
  } catch {
    throw new OperationFailure({
      id: target.url,
      status: 400,
      code: 'invalid-params',
      title: 'Invalid target',
      detail: `target "${target.url}" is not a URL`,
    });
  }
}

// A target this realm does not contain is refused here, before anything reads
// it: a foreign URL is not this core's to answer for, and peeking the index for
// one would be a read taken on a question already settled. A URL that does not
// parse is left alone — the executor has the better refusal for that.
function assertInRealm(core: OperationCore, target: OperationTarget): void {
  if (target.kind === 'type') {
    // A type target names the realm its operation is scoped to, which for a
    // create is the realm the card is minted in. An unparseable one is the
    // caller's mistake rather than something to throw out of a URL
    // constructor deeper in.
    let realm = parseTargetURL(target.realm);
    if (!realm) {
      throw new OperationFailure({
        status: 400,
        code: 'invalid-params',
        title: 'Invalid target',
        detail: `target realm "${target.realm}" is not a URL`,
      });
    }
    // Another realm's type target is not this core's to resolve. Its ref
    // would be resolved against that realm, and its operation would be judged
    // against this realm's policy.
    if (
      ensureTrailingSlash(realm.href) !== ensureTrailingSlash(core.realmURL)
    ) {
      throw new OperationFailure({
        status: 400,
        code: 'invalid-params',
        title: 'Invalid target',
        detail:
          `target realm ${target.realm} is not ${core.realmURL}; an ` +
          `operation runs in the realm that serves it`,
      });
    }
    return;
  }
  let url = parseTargetURL(target.url);
  if (url) {
    localPathFor(core, url);
  }
}

// The type entry a target's operations are declared on. Undefined where it
// cannot be read — an unresolvable ref, an index row with no `adoptsFrom`, an
// unreachable module. Callers decide what that means for them.
//
// A type target's entry is read whole, its definition with the adoption chain
// recorded beside it, because the policy gate judges the type by that chain.
// Read apart, a module edit landing between the two reads would pair one
// type's declarations with another's chain. A card's chain is its own row's,
// so an instance target reads the definition alone.
async function definitionFor(
  core: OperationCore,
  target: OperationTarget,
  scope: OperationScope,
): Promise<{ definition: Definition; types?: string[] } | undefined> {
  let codeRef: CodeRef | undefined;
  let relativeTo: URL;
  if (target.kind === 'type') {
    codeRef = target.codeRef;
    relativeTo = new URL(target.realm);
  } else {
    let url = parseTargetURL(target.url);
    if (!url) {
      return undefined;
    }
    relativeTo = url;
    // A file names its type by its extension; a card names its own in the
    // stored JSON the index holds. Either way the type's entry is what carries
    // the declarations, so a `read` declared on a file def subclass resolves
    // the same as one declared on a card.
    codeRef = urlNamesFile(url)
      ? core.fileDefCodeRef(url)
      : await adoptsFromOf(scope, url);
  }
  if (!codeRef) {
    return undefined;
  }
  let resolved = core.resolveCodeRef(codeRef, relativeTo);
  if (!resolved) {
    return undefined;
  }
  return await unresolvableAsUndefined(async () => {
    if (target.kind === 'type') {
      return await core.definitionLookup.lookupDefinitionEntry(resolved);
    }
    let definition = await core.definitionLookup.lookupDefinition(resolved);
    return definition ? { definition } : undefined;
  });
}

// The type an operation on `target` resolves through, as the module and export
// a binding records: the type a type target names, or the one a card adopts
// from, its module resolved against the realm with any executable extension
// trimmed, as an approval resolves the type it names.
export async function resolvedTypeOf(
  core: OperationCore,
  target: OperationTarget,
  scope: OperationScope,
): Promise<{ module: string; name: string } | undefined> {
  let codeRef: CodeRef | undefined;
  let relativeTo: URL | undefined;
  if (target.kind === 'type') {
    codeRef = target.codeRef;
    relativeTo = new URL(target.realm);
  } else {
    relativeTo = parseTargetURL(target.url);
    codeRef = relativeTo ? await adoptsFromOf(scope, relativeTo) : undefined;
  }
  let resolved =
    codeRef && relativeTo
      ? core.resolveCodeRef(codeRef, relativeTo)
      : undefined;
  return resolved
    ? {
        module: trimExecutableExtension(String(resolved.module)),
        name: resolved.name,
      }
    : undefined;
}

// The type a stored card names, read off the index row rather than the source
// file: the row is the realm's canonical view and the peek costs no link
// expansion.
async function adoptsFromOf(
  scope: OperationScope,
  url: URL,
): Promise<CodeRef | undefined> {
  let row = await scope.peekInstance(url);
  if (row?.type !== 'instance') {
    return undefined;
  }
  return row.instance.meta?.adoptsFrom;
}

// The target's kind as far as the target itself can say, for a behavior that
// will not read a definition to find out. An instance target's kind never
// needed one — it comes from the URL — so the only answer lost is a type
// target's, which is `undefined` here rather than guessed. That is the whole
// answer for a stored-bytes read: a type has no stored bytes, so it carries no
// operation that serves them, and saying so does not depend on which kind of
// def the type turns out to be. A `FieldDef` type refuses for that reason and
// not because a field def carries nothing.
function definitionFreeKind(target: OperationTarget): DefKind | undefined {
  return target.kind === 'instance' ? defKindFor(target, undefined) : undefined;
}

function defKindFor(
  target: OperationTarget,
  definition: Definition | undefined,
): DefKind {
  if (target.kind === 'instance') {
    // Anything addressable by URL that is not a file is a card. Fields have no
    // URL, so an instance target can never be one, and a card whose type entry
    // is unreadable is still a card — which is what keeps a broken module's
    // cards readable.
    let url = parseTargetURL(target.url);
    return url && urlNamesFile(url) ? 'file-def' : 'card-def';
  }
  // A type target has nothing but its ref to go on, so an entry that cannot be
  // read leaves the kind genuinely unknown. That is reported where the ref is
  // resolved rather than being read as a field def here.
  return definition!.type;
}

function parseTargetURL(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function notAllowed(
  target: OperationTarget,
  name: string,
  // Absent only for a type target reached by a behavior that reads no
  // definition, and unread in that case: the message below takes a type
  // target's own terms instead.
  kind: DefKind | undefined,
  base: BaseOperation,
): OperationFailure {
  // A type target's kind is inferred from an entry that cannot say `file-def`,
  // so naming the kind there would report a file def as a field def. The
  // target's own terms are accurate either way.
  let because =
    target.kind === 'instance' && kind
      ? `a ${kind} allows ${describeAllowed(kind, target)}`
      : `a "${base}" runs against an instance, and a type is not one`;
  return new OperationFailure({
    id: targetId(target),
    status: 405,
    code: 'operation-not-allowed',
    title: 'Operation not allowed',
    detail:
      `operation "${name}" is a "${base}", which ${describeTarget(target)} ` +
      `does not carry: ${because}`,
  });
}

function describeAllowed(kind: DefKind, target: OperationTarget): string {
  // Asked through `carries` rather than read off the table, so a refusal lists
  // what this target actually carries — which for an instance target includes
  // the file writes the table admits on top of its kind.
  let allowed = (Object.keys(ALL_BASE_OPERATIONS) as BaseOperation[]).filter(
    (base) => carries(target, kind, base),
  );
  return allowed.length > 0 ? allowed.join(', ') : 'no operations';
}

function describeTarget(target: OperationTarget): string {
  return target.kind === 'instance'
    ? target.url
    : JSON.stringify(target.codeRef);
}

// The refusal of a name the target has no operation by. It also carries the
// target and the names the target does have, its declared operations and the
// built-ins its kind carries, which the operations envelope asks the
// capability check about, so the refusal lists only those the caller may run.
// Neither is on the wire: a name the caller may not run is not theirs to learn.
export class UnknownOperationFailure extends OperationFailure {
  readonly target: OperationTarget;
  readonly candidates: readonly string[];

  constructor(
    error: OperationError,
    target: OperationTarget,
    candidates: readonly string[],
  ) {
    super(error);
    this.target = target;
    this.candidates = candidates;
  }

  withError(error: OperationError): UnknownOperationFailure {
    return new UnknownOperationFailure(error, this.target, this.candidates);
  }
}

// Whether an operation on `base` runs in an operations batch on this kind of
// target, which is what a refusal of an unknown name in a batch offers in its
// place. A saved search and a read of stored bytes never run in a batch
// (`assertTravelsInEnvelope`). A type is only what a create mints from, and
// every other behavior runs against a stored card or file, where a create
// runs too when it names the type it mints (`of`): it reads the card for
// context.
function runsInBatchOn(
  target: OperationTarget,
  base: BaseOperation,
  of: CodeRef | undefined,
): boolean {
  if (base === 'query' || base === 'readSource') {
    return false;
  }
  if (target.kind === 'type') {
    return base === 'create';
  }
  return base !== 'create' || of !== undefined;
}

function targetId(target: OperationTarget): string | undefined {
  return target.kind === 'instance' ? target.url : undefined;
}

function describeIssues(definition: OperationDefinition): string {
  let issues = definition.issues ?? [];
  if (issues.length === 0) {
    return 'no findings were recorded';
  }
  return issues
    .map((issue) => `${issue.code} at ${issue.path} — ${issue.message}`)
    .join('; ');
}
