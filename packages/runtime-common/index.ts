import type {
  CardResource,
  FileMetaResource,
  LinkableResource,
  LooseLinkableResource,
  Meta,
} from './resource-types.ts';
import type { CodeRef, ResolvedCodeRef } from './code-ref.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import { internalKeyOf } from './internal-key.ts';
import type { RenderRouteOptions } from './render-route-options.ts';
import type { Definition } from './definitions.ts';
import type { QueueClaim } from './jobs/queue-claim.ts';
import type { OperationsTransport } from './card-operations/client.ts';
import type { OperationLoweringIssue } from './card-operations/types.ts';
import type {
  CaptureContentType,
  CaptureMedia,
  CaptureOutputType,
  OnDemandCaptureFormat,
  CaptureManifest,
} from './capture-spec.ts';
import type { ErrorEntry, RenderErrorSummary } from './error.ts';
import type { UnresolvedHostRouteLinkRecord } from './host-route-link.ts';
export { describeError } from './describe-error.ts';
import {
  isPrefixForm,
  rri,
  type RealmResourceIdentifier,
} from './realm-identifiers.ts';

import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type { FileDef } from '@cardstack/base/file-api';

export { now, nowDate } from './clock.ts';
export {
  recordModuleCompile,
  takeModuleCompileStats,
  type ModuleCompileStats,
} from './module-compile-stats.ts';
export interface LooseSingleResourceDocument<T extends LinkableResource> {
  data: LooseLinkableResource<T>;
  included?: LooseLinkableResource<LinkableResource>[];
}

export interface LooseSingleCardDocument {
  data: LooseLinkableResource<CardResource>;
  included?: LinkableResource[];
}

export interface LooseSingleFileMetaDocument {
  data: LooseLinkableResource<FileMetaResource>;
  included?: LinkableResource[];
}

export type PatchData = {
  attributes?: CardResource['attributes'];
  relationships?: CardResource['relationships'];
  meta?: {
    fields: Meta['fields'];
  };
};

// A broken `linksTo` / `linksToMany` target found on the rendered
// instance, recorded as searchable metadata on the (successful) index
// entry. The card itself indexes as `type='instance'` — the broken slot
// renders a placeholder and the reference is preserved on the wire — so
// this is the only direct, indexed signal that lets a consumer (AI
// tooling, realm-health reports) enumerate cards-with-broken-links
// without parsing the rendered HTML or re-running `getBrokenLinks` at
// read time. `errorDoc` is intentionally omitted: it's large, and the
// error detail is still available at runtime via
// `getRelationshipMembershipState(card, fieldName)` and inline in the rendered placeholder.
export interface BrokenLinkSummary {
  // The declared `linksTo` / `linksToMany` field holding the broken reference.
  fieldName: string;
  // The broken target reference, preserved from the relationship state.
  reference: string;
  // `'error'` for a generic upstream failure, `'not-found'` for an HTTP 404.
  kind: 'error' | 'not-found';
}

// A `searchable` annotation path that didn't resolve against the definition
// graph when the module's definitions were built. Recorded on the module
// render's `meta.diagnostics` and persisted to `modules.diagnostics` so a typo
// / removed field / un-routable segment is visible to authors instead of
// silently making nothing searchable. Definition build is decoupled in time
// from the edit, so these are logged, never thrown; the path is simply not
// followed. Omitted entirely when every annotation in the module resolves.
export interface SearchablePathDiagnostic {
  // The card/field def whose field carried the annotation, as the
  // `internalKeyFor` CodeRef string (a module exports several defs, so the
  // owning def is named to pinpoint the source).
  codeRef: string;
  // The immediate field holding the `searchable` annotation.
  fieldName: string;
  // The dotted `searchable` path that failed to resolve.
  path: string;
}

// A problem found while lowering an `@operation` declaration into the data
// the realm executes — a clause naming a field the type does not have, a
// write into a computed field, a raw program that does not parse. Recorded on
// the module render's `meta.diagnostics` and persisted to
// `modules.diagnostics`, the same channel `searchablePathIssues` travels, so
// an author sees a bad declaration where they see a bad `searchable` path.
// The operation is still stored (flagged `invalid` in the definition entry),
// so invoking it reports the problem rather than reading as unknown.
export interface OperationLoweringDiagnostic extends OperationLoweringIssue {
  // The card/field def carrying the declaration, as the `internalKeyFor`
  // CodeRef string.
  codeRef: string;
}

// A failure to parse a markdown file's leading YAML frontmatter block,
// recorded as a finding on the (still successful) index entry. The file
// indexes fine — `extractAttributes` falls back to treating the whole file
// as body when the frontmatter won't parse — so without this the failure is
// invisible and any frontmatter-declared behavior (e.g. a skill's `commands`)
// silently disappears. Surfaced on `diagnostics.frontmatterParseError` so the
// `/_indexing-errors` surface can flag it the way it flags `brokenLinks`,
// letting authors see and fix the YAML rather than wonder where their
// commands went.
export interface FrontmatterParseError {
  // The YAML parser's error message.
  message: string;
  // 1-based line within the frontmatter block where the parse failed, when
  // the parser reports a position. Omitted otherwise.
  line?: number;
  // 1-based column within that line, when reported.
  column?: number;
}

export {
  FRONTMATTER_DIAGNOSTICS_SYMBOL,
  FRONTMATTER_FILE_META_VALUE_SYMBOL,
  FRONTMATTER_PARSE_ERROR_SYMBOL,
} from './file-extract/symbols.ts';

// One tool a skill's frontmatter declared whose schema generation failed
// during file extraction — the module wouldn't load, the export was missing,
// or the tool's input-schema generation threw. The skill still indexes
// (instructions plus whichever tools did enrich), so this diagnostics entry
// is the only indexed signal that the tool won't be callable. Surfaced on
// `diagnostics.toolSchemaErrors`, alongside `frontmatterParseError`, via
// `/_indexing-errors`.
export interface ToolSchemaError {
  // The tool's code ref as resolved at extract time (absolute module URL, or
  // the package specifier verbatim when the module isn't realm-hosted).
  module: string;
  name: string;
  message: string;
}

// One performed load of a link target during search-doc production. `path`
// is the dotted field path (from the indexed card's root) of the `linksTo` /
// `linksToMany` field that owns the link; `target` is the resolved
// (absolute) URL that was loaded. A `linksToMany` field produces one entry
// per loaded slot, all sharing the field's `path` and distinguished by
// `target`. A load fired through a field getter — a computed reading a link
// loads via the getter's lazy path, not the generator's targeted loading —
// carries an empty `path`, since the store observing it can't name the
// owning field. Only actual loads are represented — a target already
// resident in the store (or served from the job-scoped document cache)
// records a near-zero entry that the persistence floor drops. Independent
// branches of the walk load concurrently, so entries overlap in time: each
// `ms` is that load's own wall-clock span, and the entries don't sum to the
// walk's elapsed time.
export interface SearchDocLinkLoad {
  path: string;
  target: string;
  ms: number;
}

// Mutable out-param collector `searchDocFromFields` fills in place while it
// walks the card. Each sub-collector is opt-in: the generator only spends
// timer calls on the channels the caller supplies. Values are raw
// (unbounded, unrounded) — the render.meta route prunes to the slowest
// entries before persisting onto `boxel_index.diagnostics`.
export interface SearchDocTimings {
  // Dotted field path → inclusive evaluation wall-clock. A parent field's
  // time includes its nested fields' (and its link loads'), so a slow leaf
  // surfaces alongside every ancestor on its path — the drill-down reads
  // directly from the keys. Plural fields accumulate across their items
  // under one key.
  fieldsMs?: Record<string, number>;
  // One entry per link-target load the walk performed.
  linkLoads?: SearchDocLinkLoad[];
}

// Wall-clock of the four phases the host's `render` route runs to build the
// render model, before any child route (`render.meta`, `render.html`) does
// its own work. The route sets a `renderStage` breadcrumb at each of these
// transitions for the timeout path; these are the same boundaries, stamped
// with elapsed time so a SUCCESSFUL visit accounts for them too.
//
// They matter because the model build is charged to whichever route step
// happened to trigger the parent transition. On an index visit that is the
// `render.meta` step, so `indexRoutesMs.card.meta` contains the whole model
// build on top of the search doc and serialization it measures — which is
// why a `meta` bucket can dwarf `searchDocMs + serializeMs` with nothing to
// show for the difference. On a fused visit the isolated HTML render
// triggers it instead, and the build lands in
// `renderFormatsMs.card.isolated`.
//
// A model is built once per visit and shared by every route step in it, so
// these four numbers are per-visit, not per-step. A stage is absent when it
// did not complete — the model build that a render timeout interrupts
// reports the stages it finished, and `renderStage` / `stageAgeMs` name the
// one it was in.
export interface BuildModelStagesMs {
  // Fetching the card's source document from the realm.
  fetchSource?: number;
  // Resolving `adoptsFrom` — loading and evaluating the card's module graph
  // — plus the realm-meta and declared-capture lookups that follow it.
  // The dominant stage on a cold module graph; `moduleEvaluationsMs` names
  // the individual modules.
  deriveType?: number;
  // Instantiating the card from the document: `store.add`, i.e. the
  // recursive field deserialization. `hydrateFieldsMs` breaks it down per
  // field.
  hydrate?: number;
  // Draining the loads hydration fired — `store.loaded()`.
  // `storeSettleWaits` names what was awaited.
  storeSettle?: number;
}

// One module the Loader evaluated during a visit's model build, with the
// wall-clock of its synchronous body (Glimmer template compilation and
// other top-level side effects). Attributed to the visit by diffing the
// Loader's rolling evaluation history across the build, so a warm tab
// reports only the modules THIS visit paid for — a second visit of the same
// card type reports none, which is itself the reading that says the graph
// was already warm.
export interface ModuleEvaluation {
  url: string;
  ms: number;
}

// One thing `store.loaded()` waited on during the model build's settle
// stage. `card` and `file` targets are the loaded URL; a `query` target is
// the query load's `source` label, qualified by the owning field when the
// load names one. Loads run concurrently, so entries overlap in time and do
// not sum to `buildModelMs.storeSettle`.
export interface StoreSettleWait {
  kind: 'card' | 'file' | 'query';
  target: string;
  ms: number;
}

// The host render route's account of building the render model. Shared by
// both diagnostic shapes that carry it, so a reader queries one set of keys
// whichever path produced the row.
//
// The success path reports all of it on the `render.meta` payload
// (`PrerenderMetaDiagnostics`). The timeout path reads what a stalled page
// can still answer through `__boxelRenderDiagnostics`
// (`RenderTimeoutDiagnostics`): the stage buckets that closed, and the
// hydration breakdown collected so far — the two a stall inside the build
// is diagnosed from. The module and settle-wait lists are assembled only
// when the build completes, so a timed-out row carries neither.
export interface BuildModelDiagnostics {
  buildModelMs?: BuildModelStagesMs;
  // The slowest modules evaluated during the model build. Bounded the same
  // way as `searchDocFieldsMs`: only entries at/over a floor, slowest first,
  // capped.
  //
  // Attributed to the visit by diffing the Loader's rolling slowest-N
  // history, which is kept for the loader's whole life, not per render. That
  // history SATURATES: one cold card can fill every slot, and a later card's
  // modest evaluations are then dropped on insert and never show up in the
  // diff. So an empty list does NOT mean "this visit evaluated nothing" —
  // read `moduleEvaluationCount` for that, which cannot be evicted.
  moduleEvaluationsMs?: ModuleEvaluation[];
  // How many modules the visit's model build evaluated, and their summed
  // wall-clock, from the Loader's monotonic counters. Unlike
  // `moduleEvaluationsMs` these are complete: a count of zero is the only
  // thing that means the module graph was already warm, and a large count
  // with an empty list means the evaluations lost the slowest-N race to an
  // earlier card in the same job rather than not happening.
  moduleEvaluationCount?: number;
  moduleEvaluationTotalMs?: number;
  // How many of those evaluations were of a module the tab's page had
  // already evaluated, whether in a loader since replaced or in the same
  // loader after it dropped the module: the evaluations a lost graph cost.
  // The rest are each module's first evaluation on the page, which a
  // newly opened page — a pool spawn, or a replacement for an evicted tab —
  // pays for whatever it renders, so a nonzero `moduleEvaluationCount` with
  // no `loaderResetReason` and no re-evaluations is a cold page rather than a
  // dropped graph.
  moduleReEvaluationCount?: number;
  // Every module the build evaluated, in the order it evaluated them, when
  // there were few enough to name them all (ten or fewer). Unlike
  // `moduleEvaluationsMs` this keeps evaluations under the timing floor, so a
  // small nonzero count on a warm tab always says which modules it was.
  evaluatedModules?: string[];
  // Present only when the tab's loader was cleared since its previous render
  // visit, by this visit or by something else on the tab, naming what
  // cleared it. Each makes a nonzero
  // `moduleEvaluationCount` expected rather than surprising, and each says
  // something different about who is answerable for it:
  //
  //   - `clearCache` and `loaderEpoch` follow from an executable changing.
  //     The epoch moved, or the flag was armed, because the pass invalidated
  //     a module, so the re-fetch and re-evaluation is that change's price
  //     and not a property of the card.
  //   - `firstEpoch` does not. The tab had recorded no epoch of this realm's
  //     series, so this is its first epoch-carrying visit, and the discard is
  //     the price of where the pool ran the pass rather than of anything the
  //     pass did. It reaches a warm loader either way — a pooled tab boots
  //     the host app before serving anything, so a reset always discards
  //     something; what varies is whether the pass caused the reset.
  //
  //   - `betweenVisits` names a replacement the render route did not make:
  //     something else holding the loader service replaced the loader after
  //     the tab's previous render visit. `loaderReplacedBy` carries the
  //     reason the replacement gave, which says who is answerable, for
  //     example the module route synchronizing its own epoch series, the
  //     store rebuilding for a code change, or an in-browser indexing pass
  //     clearing the loader before it renders.
  //
  // So a count attributable to the pass is `clearCache` or `loaderEpoch`, and
  // a fleet showing mostly `firstEpoch` is a pool-routing finding rather than
  // an indexing one. Absence alongside a count whose
  // `moduleReEvaluationCount` is zero is each module's first evaluation on
  // this page: a newly opened page, or a card reaching modules no earlier
  // visit on it had. Absence alongside re-evaluations is none of these, and
  // is worth a look: a graph lost without a replacement being recorded.
  loaderResetReason?:
    | 'clearCache'
    | 'loaderEpoch'
    | 'firstEpoch'
    | 'betweenVisits';
  // Present only with `loaderResetReason: 'betweenVisits'`: the reason the
  // replacing caller gave the loader service, such as the module route's
  // epoch synchronization. When several replacements landed between two
  // visits, the last one's.
  loaderReplacedBy?: string;
  // Where the card branch got the instance's stored bytes: 'stash' when the
  // visit carried them (`PrerenderVisitArgs.cardSource`) and the model was
  // built without a `card+source` GET, 'fetch' when the render read them
  // itself. Absent on a render with no card branch at all (a file-only visit).
  //
  // This is what makes the read collapse observable rather than inferred. The
  // failure it exists to catch is silent: a stash that is written but not
  // honored leaves the render fetching, the row correct, and every
  // row-correctness assertion green — so the only way to tell the two apart is
  // to record which path ran. `buildModelMs.fetchSource` narrows on the same
  // question but answers it with a duration, which needs a threshold and a
  // warm network to read.
  //
  // Carried out on the `render.meta` payload, which only the index visit runs
  // — so on a row this describes the read behind the row's document. The
  // prerender-html visit stashes and consumes a source the same way but never
  // enters that route, so its own choice is reported nowhere.
  cardSourceFrom?: 'stash' | 'fetch';
  // Per-field hydration wall-clock, keyed by dotted field path from the
  // card's root — the deserialization sibling of `searchDocFieldsMs`, and
  // the breakdown of `buildModelMs.hydrate`. Same bounding, so a cheap card
  // records nothing.
  //
  // The keys are a naming scheme, NOT a tree with an inclusive invariant,
  // and two things break the "parent covers its children" reading:
  //
  //   - Sibling fields deserialize concurrently under one `Promise.all`, so
  //     their spans overlap and do not sum to `hydrate`.
  //   - A plural field's items all report under the OWNING field's path, so
  //     a nested key accumulates across items while the owning field's own
  //     key is a single span over those (concurrent) items. A child key can
  //     therefore exceed its parent's, and the floor can keep a child while
  //     pruning the parent out.
  //
  // So read each value as that key's own measured cost and use the path to
  // locate the field, not to reconstruct a hierarchy.
  hydrateFieldsMs?: Record<string, number>;
  // The slowest loads the settle stage drained, same bounding again.
  // Separates "hydration fired a slow link load" from "hydration itself was
  // expensive" (a hot `hydrateFieldsMs` path with no matching wait).
  storeSettleWaits?: StoreSettleWait[];
}

// What the host's render load-stability loop reports when it settles: the
// passes it ran, and the time those passes spent waiting on the store's
// in-flight loads and on the next render frame. `totalMs` is the loop's
// wall-clock on the page's clock; the remainder after the two waits is the
// loop's own bookkeeping.
export interface RenderSettleReport {
  passes: number;
  storeLoadMs: number;
  frameWaitMs: number;
  totalMs: number;
  // Present when the loop ran out of passes with loads still starting, so
  // what was rendered hadn't settled.
  gaveUp?: true;
}

// Per-render computed-field counters captured by the host's render.meta
// route. Emitted alongside PrerenderMeta so the Prerenderer can lift them
// onto `response.meta.diagnostics` and the indexer can persist them onto
// `boxel_index.diagnostics`. All fields optional — older host
// builds that predate the counters omit the block entirely.
export interface PrerenderMetaDiagnostics extends BuildModelDiagnostics {
  // Number of `computeVia` invocations that ran during the
  // serializeCard + searchDoc traversal for this card. After the
  // pass-scoped memo lands this is one call per distinct computed read
  // per card-instance touched in the pass.
  computedCalls?: number;
  // Number of times the pass memo short-circuited a repeated read of
  // the same computed in the same traversal. `computedCalls +
  // computedCacheHits` is the total computed-read pressure of the
  // pass; the ratio tells you how much duplicate work the memo elided.
  computedCacheHits?: number;
  // Wall-clock loading the `card-api` base module, the render.meta route's
  // first await. Per-loader cached like `searchableLoadMs`, so the first
  // card a tab renders pays the module load and the rest read ~0 — which is
  // what makes a first-in-tab card's `meta` bucket an outlier.
  cardApiLoadMs?: number;
  // Wall-clock the render.meta route spent awaiting the render model's ready
  // settle — the parent `render` route's load-stability loop, which it kicks
  // off and returns from, so this await is where the settle is paid for. A
  // serial phase of the `meta` route step and often the largest one after
  // the model build itself. On a visit whose html render already drove the
  // settle this is ~0 and the cost sits in that render's format bucket.
  readySettleMs?: number;
  // Wall-clock loading the `searchable` base module the search-doc generator
  // lives in. Per-loader cached, so the first card in a job to reach it pays
  // the whole module load and every card after it reads ~0 — which is what
  // makes an otherwise unremarkable card's `meta` bucket an outlier.
  searchableLoadMs?: number;
  // Wall-clock of the host-side serializeCard call.
  serializeMs?: number;
  // Wall-clock of the searchable walk that produced the doc — the first
  // walk against a stable load generation. It never waits on getter-fired
  // loads (those mark a walk unstable and it is discarded), but it can
  // include targeted `searchable`-route loads it consumed inline — the
  // first walk to reach a target performs its load, and a first-walk-stable
  // card performs them all here. Each such load is itemized in
  // `searchDocLinkLoads`; because loads run concurrently their entries
  // overlap, so read a load-entry-bearing `searchDocMs` as an upper bound
  // on evaluation time rather than subtracting the entries out.
  searchDocMs?: number;
  // Wall-clock spent driving the card's getter-fired link loads to
  // quiescence before the walk that produced the doc: the discarded walk
  // passes and their load drains. Read `searchDocLinkLoads` for the
  // per-target load breakdown (its entries span both this and the
  // doc-producing walk). Near-zero when the first walk settled.
  searchDocSettleMs?: number;
  // How many walk passes were discarded before one ran against a stable
  // load generation. Each pass loads one more dependency-depth wave, so a
  // high count means a deep searchable/computed link chain (capped
  // host-side; the cap logs a warning). Zero when the first walk settled —
  // the card fired no lazy getter loads.
  searchDocSettlePasses?: number;
  // Per-field inclusive evaluation timings from the timed searchDoc walk,
  // keyed by dotted field path from the indexed card's root (a parent's
  // time includes its children's, so a slow leaf appears alongside its
  // ancestors). Bounded: only the slowest fields at/over a floor are
  // persisted, so a typical ~1 ms search doc records nothing and a slow one
  // records its hot paths — the retained entries' (top-level) sum accounts
  // for `searchDocMs`. A large `searchDocMs` with NO entries means death by
  // a thousand cheap fields rather than one hot path. Omitted when empty.
  searchDocFieldsMs?: Record<string, number>;
  // The slowest searchable link-target loads performed while producing this
  // row's search doc — the settle passes' loads plus any the timed walk
  // still performed — same bounding as `searchDocFieldsMs`. Separates "the
  // linked instance was slow to load" (an entry here) from "the field was
  // expensive to compute" (a hot `searchDocFieldsMs` path with no matching
  // load). Omitted when empty.
  searchDocLinkLoads?: SearchDocLinkLoad[];
  // The render.meta route's own wall-clock, split into its serial phases.
  // Every number below is measured around its own span, so their sum
  // against `metaModelMs` tests the breakdown rather than restating it; what
  // they leave over is the hook's un-itemized bookkeeping (pruning the
  // timing lists, the relationship strip after serialization).
  //
  // `metaModelMs` is the model hook from entry to return: every phase above
  // (`cardApiLoadMs`, `readySettleMs`, `searchableLoadMs`, the search-doc
  // walk, `serializeMs`, `fileExtractMs`) plus the ones below. It runs inside
  // the runner's `metaStepMs.routeWait`, which waits for the route the hook
  // resolves.
  metaModelMs?: number;
  // From the prerender server's request for the meta step's transition to
  // the meta model hook starting, read off the page's own clock. On an index
  // visit the parent `render` route builds the model in this span, so it
  // contains `buildModelMs`; the rest is the router resolving the
  // transition. Absent when the step's transition carried no start stamp.
  routerToModelMs?: number;
  // Building the row's dependency list: snapshotting the runtime tracker and
  // unioning it with the render's captured deps and the searchable walk's.
  depsUnionMs?: number;
  // Converting that list to its registered-prefix form for the payload.
  depsUnresolveMs?: number;
  // Entries in the row's dependency list, the size both deps spans above
  // scale with.
  depsCount?: number;
  // Walking the card's class chain for its type refs and display names,
  // and converting the refs to their internal keys.
  typesMs?: number;
  // Scanning the instance for broken `linksTo` / `linksToMany` targets.
  brokenLinksMs?: number;
  // Broken `linksTo` / `linksToMany` targets found on the rendered
  // instance after the store settled. Captured by the render.meta scan
  // and persisted to `boxel_index.diagnostics.brokenLinks` so
  // cards-with-broken-links are cheaply enumerable. Omitted entirely
  // when the card has no broken links.
  brokenLinks?: BrokenLinkSummary[];
  // Declared-capture slots whose capture failed during the
  // prerender-html visit. The row publishes normally — a failed capture is
  // an absent capture, not an errored card (the brokenLinks model) — and
  // the manifest simply omits the name, so this is the only indexed signal
  // that a declared capture is missing. Omitted when every slot captured.
  captureErrors?: DeclaredCaptureError[];
  // How many consecutive prerender-html renders of this row have recorded
  // at least one declared-capture failure, under any name. The row-level
  // companion to each entry's `consecutiveFailures`: a per-name run resets
  // whenever the failing name changes (a roster-level '*' failure
  // alternating with a per-name one, format groups failing on alternating
  // renders), so the reconcile sweep's retry cap is enforced against this
  // counter, which no name change can reset. A render that records no
  // capture errors drops it along with `captureErrors`.
  captureFailureRenders?: number;
  // Consecutive renders that withheld a stale-shell failure for this row.
  // Withholding removes the `has_error` that would have told an operator to
  // reindex, so the reconcile sweep re-drives these instead — and this bounds
  // that retrying, for the case where the shells never do agree.
  staleShellFailureRenders?: number;
  // The gateway-failure twin of `staleShellFailureRenders`: consecutive
  // renders that withheld a gateway/network failure for this row. Withholding
  // clears the `has_error` that would have asked for a reindex, so the
  // reconcile sweep re-drives these — and this bounds that, for a gateway
  // failure that keeps recurring rather than clearing on the next render.
  gatewayFailureRenders?: number;
  // The transient-render-failure twin: the renders (or index visits) of this
  // row in its current run of transient failures, the failure plus each of the
  // reconcile sweep's retries that failed. The sweep retries the row with
  // backoff while this is at most `TRANSIENT_RENDER_FAILURE_RETRY_CAP`; past it
  // the row keeps its stale content and `_indexing-errors` lists it. A success
  // ends the run, and a visit made for another reason starts a new one
  // (`continuesTransientRenderRun`).
  transientRenderFailureRenders?: number;
  // The queue job whose attempt wrote that failure. A retry job enqueued
  // after it, which finished without rewriting the row, died; the reconcile
  // sweep counts such a job as a failed attempt.
  transientRenderFailureJobId?: number;
  // Per-slot wall-clock of the declared captures this visit
  // performed, keyed by slot name — the per-name decomposition of the
  // `renderFormatsMs.card.captures` aggregate, so a slow capture is
  // attributable to its slot. Failed attempts appear here too (their time
  // was spent all the same); carried-forward slots don't (nothing
  // rendered). Slots captured from one shared format render each record
  // that render's whole elapsed time, so entries can exceed the aggregate
  // when summed. Omitted when the visit captured nothing.
  captureTimingsMs?: Record<string, number>;
  // Wall-clock of the file extract a fused index render performs inside the
  // render.meta route after the card payload is materialized (see
  // FusedIndexMeta). This is the extract's share of the visit's
  // `indexRoutesMs.card.meta` bucket; a standalone render.file-extract
  // transition reports through `indexRoutesMs.file.fileExtract` instead.
  fileExtractMs?: number;
  // Unresolvable `searchable` annotation paths found while building the
  // module's definitions, persisted to `modules.diagnostics`. Populated by the
  // module-prerender route's definition-build validation, not a card render.
  // Omitted entirely when every annotation in the module resolves.
  searchablePathIssues?: SearchablePathDiagnostic[];
  // Problems found while lowering the module's `@operation` declarations,
  // persisted to `modules.diagnostics` alongside `searchablePathIssues`.
  // Omitted entirely when every declaration in the module lowers cleanly, and
  // absent for a module that declares no operations.
  operationIssues?: OperationLoweringDiagnostic[];
}

// Shared type produced by the host app when visiting the render.meta route and
// consumed by the server.
export interface PrerenderMeta {
  serialized: SingleCardDocument | null;
  searchDoc: Record<string, any> | null;
  displayNames: string[] | null;
  deps: string[] | null;
  types: string[] | null;
  // The content hash of the stored source this render read to build `serialized`
  // — persisted as `boxel_index.source_content_hash` and served as
  // `meta.version` on the card+json GET.
  //
  // It is reported from here, rather than computed by the worker over its own
  // read of the same file, because a client uses it as the base a write is
  // computed against. The two reads are separate `card+source` GETs seconds
  // apart that can be answered by different realm-server replicas, so a hash
  // taken from the worker's read can describe bytes this render never saw —
  // including, in one interleaving, NEWER bytes than the document beside it,
  // which reads to a client as a confirmation of state it never held. One read
  // behind both the document and the hash is what makes that unrepresentable.
  //
  // Null when this render built no card document (an error render, or a file
  // render, which has no stored card source behind it).
  sourceContentHash?: string | null;
  // Optional host-side timing block. The Prerenderer lifts this onto
  // `response.meta.diagnostics` so it persists to
  // `boxel_index.diagnostics` for SQL-side perf triage.
  diagnostics?: PrerenderMetaDiagnostics;
}

// A render.meta payload that also carries the file-extract result for the
// same file. Produced when the render options request both `cardRender` and
// `fileExtract`: the meta route materializes the full card payload first,
// then runs the file extract in its own dependency-tracking session, so an
// index visit of a card-instance file pays a single route transition for
// both the instance row and the file row. Drivers split `fileExtract` off
// the capture before treating the remainder as the card payload; hosts that
// don't advertise the `fusedIndexMeta` capability never receive both flags
// and produce a plain PrerenderMeta.
export interface FusedIndexMeta extends PrerenderMeta {
  fileExtract?: FileExtractResponse;
}

// Lightweight payload produced by the host app's render.types route. The
// runner needs the ancestor type list before the fitted/embedded format
// renders run, but those renders are what mark linksTo / linksToMany
// fields as "used"; running a full render.meta (with serializeCard +
// searchDoc) for that early type lookup paid the cost of one extra
// per-card traversal. /types returns just the type chain so the
// runner can drive ancestor renders without that extra walk; a single
// render.meta then runs after the fitted/embedded passes have populated
// the per-instance data bucket and the search doc picks up the linked
// fields the embedded template touched.
export interface PrerenderTypes {
  types: string[] | null;
}

export interface RenderResponse extends PrerenderMeta {
  isolatedHTML: string | null;
  headHTML: string | null;
  atomHTML: string | null;
  embeddedHTML: Record<string, string> | null;
  fittedHTML: Record<string, string> | null;
  iconHTML: string | null;
  markdown: string | null;
  error?: RenderError;
  // The card class's declared captures, present when the visit
  // args requested them (see PrerenderVisitArgs.captures) and this pass
  // reached its capture step. Absent entirely on prerenderers that don't
  // support capture (the in-browser twin) — the caller writes no manifest
  // then. Carried on the pass sub-response because each rendering owns its
  // captures: the file rendering's land on FileRenderResponse the same way.
  captures?: DeclaredCaptureVisitResult;
  // The `hrefTo` links that didn't resolve in the card's format renders,
  // which a prerender-html visit stores on the card's `prerendered_html` row,
  // also when a format render failed. Absent when every link resolved, and
  // from a prerenderer that doesn't read them (the in-browser twin).
  unresolvedHostRouteLinks?: UnresolvedHostRouteLinkRecord[];
  // How many distinct links that didn't resolve were left out of
  // `unresolvedHostRouteLinks` because it was full. Absent when none were.
  unresolvedHostRouteLinksDropped?: number;
}

// `ErrorEntry` lives in `./error.ts` alongside the `SerializedError` it wraps;
// re-exported here so barrel consumers reach it unchanged.
export type { ErrorEntry } from './error.ts';

// CS-10872: attached to timeout-class RenderErrors so the persisted
// error document tells operators *where* the time went. All fields
// are optional — this is a best-effort diagnostic payload and older
// code paths that don't populate them still work.
export interface RenderTimeoutDiagnostics extends BuildModelDiagnostics {
  // Correlation ID threaded from the client-side remote-prerenderer
  // through manager and prerender-server. Paste into a log search to
  // join all three stacks for this call.
  requestId?: string;
  // Worker-job priority of the request that produced this render.
  // Plumbed from the producer side via `Job.priority`, on the tier
  // scale defined in `queue.ts` (system tiers `0`/`1` below the user
  // tiers `9`/`10`). Read in post-mortems and in
  // `prerender-queue-snapshot` triage to tell whether a stalled render
  // was background or user-initiated work.
  priority?: number;
  // Whether this render landed on a tab that was already bound to its
  // affinity. `true` = warm tab, fast launch + cached BrowserContext
  // fetches. `false` = a freshly spawned or commandeered tab — pays
  // the cold-start cost. Triage signal: with `tabReused=true` a slow
  // render is a real render-side stall. With `false` it's a cold start,
  // and `tabProbeMs` says which kind: near-zero means the affinity simply
  // had no warm tab (a cold-start tax — look at `tabStartupMs`), while a
  // multi-second value means there WAS a warm tab and the liveness probe
  // retired it, so this render paid for someone else's wedge.
  tabReused?: boolean;
  // Total wall time spent in `PagePool.getPage` before render work
  // began. The `waits` sub-fields below each cover a specific await;
  // `launchMs` is measured around the full method and so is typically
  // >= their sum — the residual is synchronous bookkeeping (affinity
  // reassignment, LRU touch, standby top-up kickoff) that doesn't fall
  // into any bucket. For triage the sub-field breakdown is what
  // matters: which *await* dominated launch time.
  launchMs?: number;
  waits?: {
    semaphoreMs?: number;
    // Wall time spent waiting on the per-affinity file-admission
    // semaphore in PagePool (capacity = max(1, affinity tab max − 1);
    // when affinity tab max ≥ 2 this leaves at least one tab reserved
    // for module/command work). `admissionMs` ≈ `launchMs` means this
    // realm hit its own file-admission cap; `semaphoreMs` ≈ `launchMs`
    // means the whole server is saturated.
    admissionMs?: number;
    tabQueueMs?: number;
    tabStartupMs?: number;
    // Wall time spent probing warm tabs for main-thread liveness before
    // reuse. Around a millisecond on a healthy tab; a multi-second value
    // means a tab failed the probe and was retired, so this render paid
    // the probe budget plus a replacement tab instead of stalling on a
    // wedged one. Reported apart from `tabQueueMs` so a retired-tab swap
    // isn't read as warm-tab serialization.
    tabProbeMs?: number;
  };
  // The whole tab's heap as an automation run's command ended in it, read
  // over CDP (`readTabHeapUsage`): the host app's and anything earlier runs
  // on the tab left uncollected, beside the run's own. Only a run's command
  // reports it; absent when the tab didn't answer the read in time.
  tabMemory?: {
    jsUsedMB: number;
    jsTotalMB: number;
    domMB: number;
    buffersMB: number;
  };
  // Elapsed between render start and the timeout. If ~= timeoutMs the
  // render itself stalled; if << timeoutMs the launch dominated.
  renderElapsedMs?: number;
  // Sum of launch + render elapsed (server-observed).
  totalElapsedMs?: number;
  // How long the visit, after its render, waited for its tab to go back to
  // the host's standby route before answering. Kept out of
  // `renderElapsedMs`; `totalElapsedMs` includes it. Near the budget
  // (`PRERENDER_POST_RENDER_RESET_MS`) means the reset didn't land and the
  // tab was retired: the card was still holding the tab's main thread after
  // its render. Absent when no reset ran.
  postRenderResetMs?: number;
  // Capture renders only: the components of `renderElapsedMs`, measured
  // inside `runCapture`. Navigation (route transition +
  // path settle), the prerender settle wait, the image/font paint wait, and
  // the capture loop — the lone `page.screenshot` for a singular capture, or
  // each entry's viewport switch + capture for a batch. Their sum is
  // slightly under `renderElapsedMs`; the residual is the terminal-error
  // probe and dimension reads.
  captureNavMs?: number;
  captureSettleMs?: number;
  captureImagePaintMs?: number;
  cdpCaptureMs?: number;
  // Per-format wall-clock of the html-route renders in this visit, split by
  // the card rendering and the FileDef file rendering. Keys are the format
  // steps the visit ran (`isolated`, `head`, `atom`, `markdown`, and the
  // ancestor-driven `fitted` / `embedded`, each one number covering the
  // whole ancestor chain). Only populated by visits that run html steps, so
  // it tells you which format dominated `renderElapsedMs` — e.g. a slow
  // isolated template vs. a fitted render fanning out across many ancestors.
  renderFormatsMs?: {
    card?: Record<string, number>;
    file?: Record<string, number>;
  };
  // Per-route wall-clock of the index-visit route steps in this visit, split
  // by the card indexing and the FileDef file indexing — the index-half
  // sibling of `renderFormatsMs`. Keys are the route steps an index visit
  // runs: `meta` and `icon` for a card, `fileExtract` and `icon` for a file.
  // The `meta` number covers the whole `render.meta` route, so the
  // types / displayNames chain that route builds is inside that bucket, not a
  // step of its own — the standalone `types` route is html-half work driving
  // the fitted/embedded renders, and never runs on an index visit. On a
  // card-instance index visit against a fused-capable host, `meta` is the
  // consolidated transition and also contains the file extract (its share is
  // itemized as `diagnostics.fileExtractMs`), so `fileExtract` is absent;
  // `fileExtract` appears where a standalone render.file-extract transition
  // ran — non-card files, the fallback extract after a card render error, and
  // a prerender-html visit that resolves its own file resource. Only
  // populated where the index-half step actually runs, so it decomposes the
  // per-visit floor into measured route buckets rather than leaving it
  // inferred from `renderElapsedMs`: on an index visit it rides
  // `boxel_index.diagnostics`.
  indexRoutesMs?: {
    card?: Record<string, number>;
    file?: Record<string, number>;
  };
  // `renderElapsedMs` minus every step bucket the visit recorded
  // (`indexRoutesMs` + `renderFormatsMs`) — the render plumbing that sits
  // between the steps: the tab's own setup, the per-step CDP round trips,
  // the terminal-error probes and the response assembly. Emitted as a
  // measured field rather than left as arithmetic, so a reader accounting
  // for a visit's wall-clock sees a complete set of buckets and a
  // regression in the plumbing shows up on its own. Clamped at zero and
  // omitted when the visit recorded no step buckets at all (a
  // capture-capture visit, whose components are the `capture*`
  // fields).
  unattributedMs?: number;
  // The index visit's `render.meta` step (`indexRoutesMs.card.meta`) split
  // into the runner's own sub-steps, each timed around its span:
  //
  //   - `transition` — the CDP call asking the page to enter the step's
  //     route (`render.meta` with the card's id, nonce and options). Absent
  //     on a fused visit, which enters the card through the isolated render
  //     and starts the meta step at `transition2`.
  //   - `transition2` — `renderMeta`'s own transition request.
  //   - `routeWait` — waiting until the page's URL names this render's meta
  //     route. The parent model build and the meta model hook
  //     (`metaModelMs`, `routerToModelMs`) run inside this wait, so the host
  //     fields decompose it.
  //   - `settle` — the page's load-stability wait after the route resolved
  //     (`metaSettle` itemizes it).
  //   - `captureWait` — waiting for the `[data-prerender]` element to report
  //     a terminal status.
  //   - `captureRead` — the CDP call that reads the payload text out of the
  //     page (its size is `metaPayloadBytes`).
  //   - `parse` — `JSON.parse` of that text on the prerender server.
  //
  // Their sum against `indexRoutesMs.card.meta` leaves the runner's own
  // per-step wrapping (the timeout race and the step bookkeeping).
  metaStepMs?: {
    transition?: number;
    transition2?: number;
    routeWait?: number;
    settle?: number;
    captureWait?: number;
    captureRead?: number;
    parse?: number;
  };
  // Length of the meta payload text the capture read, which carries the
  // whole dependency list.
  metaPayloadBytes?: number;
  // The page's own account of the meta step's `settle`: how many
  // load-stability passes it ran, and the time those passes spent waiting on
  // the store's in-flight loads and on the next render frame. `totalMs` is
  // the loop's wall-clock as the page measured it. Absent when the page
  // reported no settle (a host build whose settle hook resolves without a
  // report, or a terminal state before the settle hook ran).
  metaSettle?: RenderSettleReport;
  // Render-phase breadcrumb set by the host app as it progresses. If
  // missing, we never reached the host route (stalled in launch/fetch).
  renderStage?: string;
  // Ms since `renderStage` was last set. Large values with empty
  // in-flight arrays are the signature of a synchronous stall
  // (e.g. Glimmer compile during module evaluation).
  stageAgeMs?: number;
  // URL lists of host-side docs that were still in flight at timeout.
  cardDocsInFlight?: string[];
  fileMetaDocsInFlight?: string[];
  // Per-URL `ageMs` for the same loads, so operators can tell which
  // single URL has been hanging the longest vs. a fan-out of many.
  cardDocLoadsInFlight?: Array<{ url: string; ageMs: number }>;
  fileMetaDocLoadsInFlight?: Array<{ url: string; ageMs: number }>;
  // Bounded top-N histories of slow *completed* loads. The store
  // keeps these across the whole attempt so the post-timeout
  // diagnostic can still see which card docs / file metas / queries
  // dominated wall time even if they completed just before the
  // timer fired.
  recentCardDocLoads?: Array<{ url: string; ms: number }>;
  recentFileMetaLoads?: Array<{ url: string; ms: number }>;
  recentQueryLoads?: Array<Record<string, unknown>>;
  // Module URLs that the Loader had started fetching but not yet
  // resolved. Each URL is a `.gts` / `.ts` cache miss in flight.
  inFlightModuleImports?: string[];
  // Module URL whose synchronous body (Glimmer compile, side-effect
  // initialisation) is currently running when the diagnostic read
  // happened. Null if evaluate isn't re-entered at the moment.
  currentlyEvaluatingModule?: string | null;
  // Top-N slowest module evaluations observed so far on this page
  // (a rolling window maintained by the Loader). Useful when the
  // stall is "many cheap compiles" rather than one slow one.
  recentModuleEvaluations?: Array<{ url: string; ms: number }>;
  // Legacy counter (kept for back-compat when the older host build
  // only exposes `__docsInFlight()`).
  docsInFlight?: number;
  // DOM snapshot from the page at timeout (prefix of outerHTML).
  capturedDom?: string | null;
  // Stack-ish summary from the blocked-timer shim.
  blockedTimerSummary?: string | null;
  // Outstanding SearchResource / query-field loads at timeout. The
  // shape mirrors QueryLoadInfo from `base/card-api.gts` but is
  // kept loose here to avoid a runtime/base circular type import.
  queryLoadsInFlight?: Array<Record<string, unknown>>;
  // Prerender-server view of the same affinity observed during the
  // call. `pendingTotal` / `maxPending` / `sameAffinityActivity`
  // represent the **peak** observed while the call was in flight —
  // the Prerenderer samples periodically and keeps the richest
  // snapshot, because the most interesting state (queued siblings
  // mid-stall) is released the moment the stuck tab is evicted, so
  // a one-shot end-of-call snapshot would miss the deadlock.
  // `affinityKey` is stable for the call. A non-empty
  // `sameAffinityActivity` on a render stuck in `waiting-stability`
  // is the signature of a self-referential prerender deadlock: the
  // host is waiting on a `/_search` / definition-lookup response
  // that's waiting on a sub-prerender queued behind this very call.
  // Populated server-side, so it's available on both timed-out and
  // slow-but-succeeded rows.
  affinitySnapshot?: {
    affinityKey: string;
    tabCount: number;
    pendingTotal: number;
    maxPending: number;
    sameAffinityActivity: Array<{
      url: string;
      kind: 'visit' | 'module';
      // Which PagePool queue this call is on. On a deadlock fingerprint
      // you'll see `queue: 'module', state: 'queued'` entries waiting
      // on the admission-semaphore-protected file queue.
      queue?: PrerenderQueue;
      state: 'queued' | 'running';
      ageMs: number;
      // Worker-job priority of the call that produced this entry.
      // Surfaced so post-mortems can see what priorities were competing
      // — e.g. a priority-10 file render stuck behind a priority-0
      // module call sticks out cleanly. Optional in the schema even
      // though fresh producers always emit a value: the same shape is
      // deserialized from `boxel_index.diagnostics`, where rows
      // persisted before priority threading landed will lack the
      // field. Consumers should treat absent as `0`.
      priority?: number;
      // The indexing batch the call belongs to; absent for a call that
      // belongs to none (a module prerender, an on-demand render). An
      // affinity can carry several batches at once, so this is what tells
      // a stalled render's own batch apart from a concurrent one.
      batchId?: string;
    }>;
  };
  // Host-emitted computed-field counters lifted out of
  // PrerenderMeta.diagnostics so they ride alongside the existing
  // server-observed timings in `boxel_index.diagnostics`.
  computedCalls?: number;
  computedCacheHits?: number;
  serializeMs?: number;
  searchDocMs?: number;
  // The following four are captured server-side on the timeout path
  // only (the in-page hooks above can come back empty when the render's
  // JS thread is wedged). Together they discriminate the render-hang
  // failure mode: an unresponsive main thread with `scriptBusyFraction`
  // near 1 is a CPU-spinning render (runaway loop / never-settling
  // Glimmer, possibly starved by co-tenant renders — see
  // `concurrentRenders`); a responsive main thread with a low script
  // fraction is a render *waiting* on something, in which case
  // `pendingNetworkRequests` names the fetch it never got back.
  //
  // Whether a probe `page.evaluate` could even round-trip within a
  // short budget. `false` means the page's JS thread is wedged (it
  // couldn't run a trivial expression), which is the signature of a
  // CPU-bound stall as opposed to a waiting one.
  mainThreadResponsive?: boolean;
  // Set when attaching a CDP session to the tab timed out. The attach is
  // answered by the browser process rather than the tab's renderer, so this
  // means Chrome as a whole had stopped answering, not just this tab.
  cdpSessionAttachTimedOut?: boolean;
  // Fraction of wall-clock the renderer's main thread spent running JS
  // (CDP `Performance` ScriptDuration delta / wall delta) over a short
  // sampling window at timeout. ~1.0 means the thread is pegged
  // executing JavaScript — a runaway sync loop or a render that never
  // settles. Near 0 means the thread is idle-waiting.
  scriptBusyFraction?: number;
  // Fraction of wall-clock spent in any main-thread task (CDP
  // `Performance` TaskDuration delta / wall delta) — a superset of
  // `scriptBusyFraction` that also counts layout / style / GC. High
  // task but low script points at non-JS main-thread work.
  taskBusyFraction?: number;
  // Renderer JS heap in use at timeout (CDP `Performance`
  // JSHeapUsedSize, bytes → MB). A climbing heap alongside a pegged
  // thread suggests an allocation-heavy runaway rather than a tight
  // CPU loop.
  jsHeapUsedMB?: number;
  // Requests the browser process still had outstanding at timeout,
  // observed out-of-band via CDP `Network` so they survive a wedged
  // JS thread. Oldest first; capped. The longest-lived entry is the
  // resource a *waiting* render is hung on.
  pendingNetworkRequests?: Array<{ url: string; ageMs: number }>;
  // How many renders this prerender process was running concurrently
  // when the timeout fired (every render passes through the same
  // server-side timeout wrapper, which keeps the count). A high value
  // alongside an unresponsive thread points at CPU starvation by
  // co-tenant renders rather than a single render's own runaway.
  concurrentRenders?: number;
}

export interface RenderError extends ErrorEntry {
  evict?: boolean;
  // Transient carrier for host-side diagnostics (render stage,
  // in-flight loads, blocked-timer summary, etc.) produced by
  // `withTimeout`. The Prerenderer lifts these onto
  // `response.meta.diagnostics` before returning, where the indexer
  // picks them up and persists them into `diagnostics`. The
  // field is dropped from the final response — callers should read
  // `response.meta.diagnostics` instead.
  diagnostics?: RenderTimeoutDiagnostics;
}

interface FileExtractResponseFields {
  id: string;
  nonce: string;
  searchDoc: Record<string, any> | null;
  resource?: FileMetaResource | null;
  // Display names walked from the resolved FileDef subclass up its prototype
  // chain (e.g. `['Markdown', 'File']`). Persisted as `boxel_index.display_names`
  // so CardsGrid's "All Files" sidebar can label each subtype.
  displayNames?: string[] | null;
  deps: string[];
  error?: RenderError;
  mismatch?: true;
  // Set when the file's leading YAML frontmatter block was present but
  // wouldn't parse. The extract still succeeds (`status: 'ready'`, body-only);
  // the file indexer merges this onto `diagnostics.frontmatterParseError` so
  // the failure surfaces via `/_indexing-errors` instead of vanishing.
  frontmatterParseError?: FrontmatterParseError;
  // Diagnostics findings the file's frontmatter contributed during the
  // extract (e.g. a skill's `toolSchemaErrors`). The extract still succeeds;
  // the file indexer merges the bag onto the row's `diagnostics` so each
  // finding surfaces via `/_indexing-errors`. Which keys the bag carries is
  // the producing `FrontmatterField` subclass's own knowledge.
  frontmatterDiagnostics?: Partial<Diagnostics>;
}

// A ready extract always carries `types`: the full ancestor chain of the class
// whose extraction succeeded, which the file indexer stamps on the row as-is.
export type FileExtractResponse =
  | (FileExtractResponseFields & { status: 'ready'; types: string[] })
  | (FileExtractResponseFields & {
      status: 'error';
      types?: string[] | null;
    });

export interface FileRenderResponse {
  isolatedHTML: string | null;
  headHTML: string | null;
  atomHTML: string | null;
  embeddedHTML: Record<string, string> | null;
  fittedHTML: Record<string, string> | null;
  iconHTML: string | null;
  markdown: string | null;
  error?: RenderError;
  // The FileDef family's declared captures — see
  // RenderResponse.captures for the presence semantics.
  captures?: DeclaredCaptureVisitResult;
}

export type FileRenderArgs = ModulePrerenderArgs & {
  fileData: {
    resource: FileMetaResource;
    fileDefCodeRef: ResolvedCodeRef;
  };
  types: string[];
};

export interface ModuleDefinitionResult {
  type: 'definition';
  moduleURL: string; // node resolution w/o extension
  definition: Definition;
  types: string[];
  // A Node entry's only: hashes of the sources its build read (the realms' and
  // the base realm's apart) and of what
  // definition parity compares, which a verdict records to tell what changed
  // since the definition was checked (`node-definitions/definition-hashes.ts`).
  sourceHash?: string;
  platformHash?: string;
  definitionHash?: string;
}

export interface ModulePrerenderModel {
  id: string;
  status: 'ready' | 'error';
  nonce: string;
  isShimmed: boolean;
  lastModified: number;
  createdAt: number;
  deps: string[];
  definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
  // Every export name of the module, not just the card/field definitions
  // that `definitions` records. Lets callers validate a codeRef whose export
  // is not a BaseDef (e.g. a skill command class) without importing the
  // module themselves. Absent on error responses and on responses from hosts
  // that predate this field.
  exports?: string[];
  error?: ErrorEntry;
}

export interface ModuleRenderResponse extends ModulePrerenderModel {
  // Server-observed timing breakdown, carried in the response body
  // so the indexer can persist it onto `boxel_index.diagnostics`
  // for both in-process and remote prerender paths without needing a
  // separate side channel.
  meta?: PrerenderResponseMeta;
}

// The icon of one definition, rendered from its class without a card.
export interface DefinitionIconPrerenderModel {
  // The definition's module and the name it is exported as.
  id: RealmResourceIdentifier;
  name: string;
  nonce: string;
  status: 'ready' | 'error';
  // The markup a card of this type gets from its icon route. Null exactly when
  // `status` is `error`, and `error` then says why.
  iconHTML: string | null;
  error?: ErrorEntry;
}

export interface DefinitionIconRenderResponse extends DefinitionIconPrerenderModel {
  // See ModuleRenderResponse.meta.
  meta?: PrerenderResponseMeta;
}

export interface PrerenderResponseMeta {
  // Aggregated diagnostic payload — server-observed timings
  // (launchMs, waits, renderElapsedMs, totalElapsedMs from
  // `RenderTimeoutDiagnostics`) plus the host-side `render.meta` block
  // (`PrerenderMetaDiagnostics`: computed-field counters and the
  // `brokenLinks` findings) lifted off the card sub-response. Typed as
  // the full persisted `Diagnostics` shape so consumers of the response
  // contract can read every lifted field — notably `brokenLinks` —
  // without casts; the write-side stamps it adds (`invalidationId`,
  // `indexedAt`) are simply absent at this stage. Populated by the
  // Prerenderer from its own timing measurements and any lifted
  // `RenderError.diagnostics`; the indexer merges in the HTTP `requestId`
  // and persists the result into the `diagnostics` column.
  diagnostics?: Diagnostics;
  // HTTP correlation ID stamped by the prerender server's Koa layer.
  // Lets operators join client → manager → prerender-server logs for
  // a single request. Absent for in-process (non-HTTP) callers.
  requestId?: string;
}

// The spans of an index visit's `indexVisitClientMs.read`, in the order they
// run. `fileRead`, `reread`, `createdAt`, `parse`, `contentMeta` and `prep`
// are serial and each measured around its own span, so their sum against
// `read` tests the split. The remainder is the visit's un-itemized
// bookkeeping: the realm-path lookup and timer setup before the first read,
// the stale-view check returning a served file, and the synchronous work
// between `parse` and `contentMeta`. `fetchHeaders`, `fetchBody` and
// `fetchMetadata` sit inside `fileRead`, and `loopLag` overlaps the whole
// read.
export interface IndexVisitReadTimings {
  // The first read of the file from the realm: every URL tried, every
  // attempt, and dating the file from the response.
  fileRead?: number;
  // Summed over that read's HTTP requests: request sent until the response
  // headers arrived, which covers the hop to the realm, any queueing on the
  // way and in the realm-server before it dispatched the request, and the
  // realm's handler up to its first byte.
  fetchHeaders?: number;
  // Summed over the same requests: response headers until the last body
  // byte.
  fetchBody?: number;
  // Summed over the requests that served the file: dating it from the
  // response. A response with no last-modified header waits here on the
  // realm's modification-time list, which the reader fetches once.
  fetchMetadata?: number;
  // HTTP requests the read made: one per URL tried plus one per retried
  // attempt.
  fetches?: number;
  // Reading the file from the volume the realm's files sit on, inside
  // `fileRead`, to a fraction of a millisecond. Absent for a file read over
  // HTTP; `fetches` is then above 0.
  disk?: number;
  // After a first read that found no file, the re-reads through the
  // realm's stale-view window (their waits included). Absent when the first
  // read served the file.
  reread?: number;
  // Looking up, or recording, the file's created-at time in the index.
  createdAt?: number;
  // Parsing the file's JSON to tell a card instance from a plain file.
  parse?: number;
  // Looking up the content hash and size the realm recorded for the file.
  contentMeta?: number;
  // Building the visit's render options and card-source argument.
  prep?: number;
  // How long the visit waited for the realm's info, which the pass reads once
  // for a round of visits and each card's visit carries. Part of the pass's
  // critical path, and not of `prep`. Absent for a visit that carries no card
  // source.
  realmInfoWait?: number;
  // The index loop reads a few visits ahead of the one rendering, so the read
  // above (`fileRead` through `contentMeta`) mostly runs while earlier visits
  // render. `readStage` is that read's wall, from its first step to its last.
  readStage?: number;
  // How long before the visit asked for its read the read had started: the
  // part of `readStage` hidden behind earlier visits. 0 for a read the visit
  // started itself.
  readAhead?: number;
  // How long the visit waited on its read after asking for it: the part of
  // `readStage` still on the pass's critical path. 0 when the read had
  // already finished.
  readWait?: number;
  // How late a zero-delay timer set as the read began fired: the time the
  // worker's event loop was busy with other work when the read started.
  // Absent when the read finished before the timer fired.
  loopLag?: number;
}

// Per-visit client-side overhead the indexer spent producing a row, measured
// outside the server-observed render timings (`totalElapsedMs` /
// `renderElapsedMs`). The index job runs its file visits serially, so this
// overhead serializes with the render and is otherwise invisible next to it;
// summed across a job's rows it accounts for most of the wall the job spends
// between server renders. The once-per-job phases (discovery, dependency
// ordering, module pre-warm, the final swap) and the aggregate row-write time
// are not attributable to a single row and live on the job result's
// `phaseTimings` (`jobs.result.phaseTimings`) instead. `indexVisit` is the one
// bucket that includes the server render: it is the whole index visit as the
// pass waits on it, so it overlaps `renderRpc` and `totalElapsedMs` rather
// than adding to them.
export interface IndexVisitClientTimings {
  // Wall on the pass's critical path before the render request: from the loop
  // asking for the visit's read (the file bytes and the file-metadata
  // lookups, read ahead of the visit) to the render request, so waiting on a
  // read still in flight, building the render options and waiting for the
  // realm's info.
  // `indexVisitReadMs` says how much of the read itself ran ahead.
  read?: number;
  // The index visit's round trip as the pass waits on it: from sending the
  // request to the prerender server to its response, the wait for a tab and
  // the server's render included. This is the browser indexer's per-card cost.
  // It covers the index visit alone: in a pass that also renders the HTML
  // with the index visit (the SQLite index), the prerender-html visit that
  // follows is not part of it.
  indexVisit?: number;
  // Render round-trip transport: the client-observed wall of the prerender
  // visit(s) minus the server-observed `totalElapsedMs` — the request/response
  // plumbing between the indexer and the prerender server (serialization,
  // network/IPC, waits not counted server-side). ~0 for the in-process (fused
  // / in-browser) prerenderer, where there is no wire hop.
  renderRpc?: number;
  // Post-render bookkeeping: dependency resolution and index-entry construction
  // between the render completing and the row write. Excludes the write itself
  // (a row cannot time its own INSERT); the job's aggregate write time lives on
  // the job result's `phaseTimings.writeMs` (`jobs.result.phaseTimings.writeMs`).
  bookkeeping?: number;
}

// Where the Node indexer spent its time on one file, and how much of the work
// was already done. The phases don't overlap: `linksMs` leaves out the
// definitions of the linked cards, and `evaluationMs` the links and definitions
// a formula waited for. `fileReadMs` isn't one of them; `readWaitMs` is. What
// `totalMs` has beyond them is reading the card's stored fields, serializing it, its search doc and its dependencies.
export interface NodeIndexVisitTimings {
  // From the visit being ready for its file to the row being ready: the Node
  // indexer's per-card cost. A read made ahead, while earlier files were
  // visited, is in it only for as long as the visit then waited for it.
  totalMs: number;
  // From the pass turning to the file to the visit starting, in whole
  // milliseconds: the wait for the file's read, and what this process did for
  // other files' reads meanwhile, such as parsing them. So over a pass, the
  // work of reading is counted, though it can be in another file's row.
  readWaitMs: number;
  // The read stage, waited for or not: the file's bytes and parsing its JSON. It
  // can be more than `totalMs`. For a file whose bytes were read before its
  // batch began, it has only what was left of that read, and can be less than
  // `diskReadMs`.
  fileReadMs: number;
  // Reading the file from the volume its realm's files sit on: opening it, its
  // stats and its bytes. Absent when the file came over HTTP.
  diskReadMs?: number;
  // Looking up definitions and the modules behind them. One read ahead is in it
  // only for as long as the visit waited for it.
  definitionsMs: number;
  // The definitions the visit used: those that were ready, in the definition
  // cache or from an earlier visit of the pass, and those it had to build.
  definitionHits: number;
  definitionMisses: number;
  // Running the formulas of the card's computed fields, and of those it reads
  // from linked cards.
  evaluationMs: number;
  // Computed fields evaluated, and reads of one that an earlier evaluation in
  // the pass answered.
  evaluations: number;
  memoHits: number;
  // Reading linked cards and files, and checking the links nothing reads.
  linksMs: number;
  // Linked cards and files read, without those an earlier visit of the pass
  // had read.
  linkLoads: number;
  // The file row's extract.
  fileExtractMs: number;
}

// The shape persisted to the `diagnostics` columns — `boxel_index` for the
// index visit's breakdown, `prerendered_html` for the prerender-html visit's
// (the two visits' costs are independently queryable per row; join them on
// url). Named `Diagnostics` (not `TimingDiagnostics`) because the block is
// not purely about timing: it also carries `brokenLinks`, the
// broken-link findings the render surfaced. Extends
// `RenderTimeoutDiagnostics` (which already carries `requestId`) with three
// write-side stamps. Every live row either channel WRITES carries all three,
// stamped as the row enters the IndexWriter's write path — so a row is
// always attributable to the pass that wrote it, whether or not its render
// reported anything. The stamps are:
//
//   - `invalidationId` — one UUID per invalidation fan-out: minted when the
//     `Batch` is created, so a from-scratch pass (which never calls
//     `invalidate()`) still has one, and refreshed at the top of each
//     `invalidate()` call so the id names one triggering change rather than
//     the batch's whole lifetime. An index pass invalidates once, so in
//     practice the id covers the batch too, and operators can `SELECT ...
//     WHERE diagnostics->>'invalidationId' = '<id>'` to read back the whole
//     fan-out. The `prerender_html` job an index pass spawns is its own
//     batch with its own id: each groups its own channel's fan-out, so join
//     the two channels on `url` (plus `generation`), never on this.
//   - `passId` — the id of the batch that wrote the row, which an index
//     pass's `realm_index_commits` row also carries, so a promoted row joins
//     to the commit that published it. A `prerender_html` job's batch
//     records no commit, so on `prerendered_html` the id only groups what
//     that attempt of the job wrote. A retried job's attempts are separate
//     passes, and a retry promotes the rows it resumed as the earlier attempt
//     staged them, so such a row names that attempt — one that never
//     committed. `boxel_index` has no `job_id` column; the ledger row of the
//     pass that did commit carries the job id both attempts share.
//   - `indexedAt` — wall-clock the write happened.
//   - `writeSeq` — the row's position within that fan-out's write order.
//
// A tombstone takes no position in the write order, so `writeSeq` is absent
// on one. The index channel's tombstones do carry the other three: they are
// written by `invalidate()` under the id it just minted, and a visited URL's
// row then overwrites its tombstone. The render channel's tombstones clear
// `diagnostics` outright and so carry none of them.
//
// Every other field is optional because writers populate incrementally:
// render-side fields come from the Prerenderer's response meta. Any stage
// may skip pieces that aren't applicable (e.g. non-timeout renders have no
// `renderStage`, in-process callers have no `requestId`).
// Extends both render-side diagnostic shapes so the persisted blob types
// every field that actually lands in it: server-observed timings from
// `RenderTimeoutDiagnostics` and the host-side `render.meta` block from
// `PrerenderMetaDiagnostics` (computed-field counters plus `brokenLinks`).
export interface Diagnostics
  extends RenderTimeoutDiagnostics, PrerenderMetaDiagnostics {
  // On a `prerendered_html` instance row, an error row included: the
  // `hrefTo` links in the card's format renders that got no routed address,
  // one entry for each distinct link, with the reason from the reverse lookup
  // (`HostRouteNoAddressReason`) and the formats that had it. A link still
  // waiting for a load, a link into another realm, a card with no id and a
  // card link in a realm with no routes are not recorded. At most
  // `MAX_UNRESOLVED_HOST_ROUTE_LINK_RECORDS` entries; the distinct links past
  // them are counted in `unresolvedHostRouteLinksDropped`. Both are absent
  // when every link resolved.
  unresolvedHostRouteLinks?: UnresolvedHostRouteLinkRecord[];
  unresolvedHostRouteLinksDropped?: number;
  invalidationId?: string;
  passId?: string;
  indexedAt?: number;
  // 0-based position of this row among the batch's row writes, stamped when
  // the row enters the write path. `indexedAt` only resolves to the
  // millisecond, and a batch's rows drain through buffered multi-row upserts
  // that share one timestamp, so this is the only field that orders two rows
  // written by the same batch. Grouped with `invalidationId`, it
  // reconstructs the visit order of either channel. A card instance
  // contributes two rows written back to back — its `file` row and its
  // `instance` row — so reduce to one position per URL rather than selecting
  // rows (a module, which has only a `file` row, is unaffected by the
  // reduction):
  //
  //   SELECT url, min((diagnostics->>'writeSeq')::int) AS seq
  //     FROM boxel_index
  //    WHERE diagnostics->>'invalidationId' = '<id>'
  //    GROUP BY url
  //    ORDER BY seq
  //
  // An incremental index pass writes the URLs its triggering write named
  // ahead of the dependents its fan-out discovered, so the targets hold the
  // lowest sequences — with two qualifications, both from
  // `prioritizeWrittenURLs`: a recorded dependency still puts a dependency
  // ahead of the URL that depends on it, and modules are written before
  // instances whether or not the write named them.
  //
  // Sequences are per batch, and a fused visit's two rows share one — its
  // `boxel_index` half and its `prerendered_html` half describe one position,
  // not two. A split pipeline's channels number independently, so a
  // sequence is only comparable within one `invalidationId`.
  //
  // A row written more than once in a pass keeps the position of its first
  // write, so a sequence marks where the pass's work on that row began and a
  // fan-out's positions stay gapless.
  //
  // Absent on a tombstoned row and on rows written before the stamp existed.
  writeSeq?: number;
  // On a row a commit's validation round wrote: the round, 1 for the first.
  // The pass's commit found that a peer pass of the realm had committed
  // something this row was read against, rolled back, and re-visited the row
  // (or reached it by extending to the peer's rows that depend on the pass).
  // Tombstones a round writes carry it too. Absent on every row a pass wrote
  // outside a round, which is every row of a pass no peer overlapped.
  validationRound?: number;
  // How the queue claimed the job that wrote this row: how long it waited
  // between enqueue and claim, and the lane and lane family it was claimed in.
  // The same object as the job's `jobs.result.queueClaim`, so a row's share of
  // a save's wait splits into queue wait and the pass's own run without a join
  // to `jobs`. Absent on a row no queue-claimed job wrote.
  queueClaim?: QueueClaim;
  // On a `prerendered_html` row written by the `prerender_html` job: the
  // generation of the live `boxel_index` row (same URL and type) that the
  // row's own generation was read from once the job's spawning index passes
  // had committed. Equal to the row's generation. Absent when there was no
  // such index row, in which case the row took the realm's committed
  // generation.
  stampedFromIndexGeneration?: number;
  // Host-shell token the prerender server had been told was current when this
  // render started, and again when its response was assembled. Two different
  // values mean the render straddled a host redeploy: the page resolved
  // modules against a bundle the realm server may already have stopped
  // serving. Unremarkable for a render that succeeded, and decisive for one
  // that failed to resolve a module — that failure then describes the
  // environment rather than the card, which is what an operator reading the
  // error row needs to know. Lives here rather than on the response meta
  // because `flattenPrerenderMeta` carries `diagnostics` onto the persisted
  // row and drops every other meta key.
  hostShellHash?: string;
  hostShellHashAtCompletion?: string;
  // The token the prerender pool had actually been re-warmed against, sampled
  // at the same two moments. It trails the reported token for as long as a
  // recycle takes, and indefinitely if that recycle fails — so the gap between
  // the two is what says a page may still have been running the outgoing
  // bundle. The reported token alone cannot: it can sit unchanged across a
  // whole render while the pool never catches up to it, which is precisely the
  // shape that poisons rows.
  //
  // Recorded so a decision made from these values is checkable afterwards
  // rather than only asserted. `hostShellHash*` says what the server was told;
  // these say what its pages were actually running.
  //
  // `null` and absent mean different things, and the difference decides
  // whether a reader may act. `null` is a sampled answer — the pool has never
  // been re-warmed against a token this server has heard, which is a genuinely
  // stale pool. Absent means nothing sampled it, so there is no verdict to
  // read: a server that predates these fields stamps nothing, and because the
  // prerender server and the worker reading these deploy separately, a worker
  // sees such responses throughout a rolling deploy. Treating absence as
  // `null` would read "no information" as "stale" and suppress a row for a
  // card that is genuinely broken, so a reader must require presence.
  warmedHostShellHash?: string | null;
  warmedHostShellHashAtCompletion?: string | null;
  // The ordering position of `warmedHostShellHash` — the position the realm
  // server claimed for that shell when it observed it. The tokens above are
  // hashes, so they answer "same shell?" and never "older shell?"; this is
  // what makes a render's bundle comparable to the one now being served, and
  // it is the value the write site copies into the row's own indexed column.
  //
  // Absent whenever no number reached the render: a realm server whose
  // database could not answer reports the token alone, and the two services
  // deploy separately, so a worker sees such responses throughout a rolling
  // deploy. Absent therefore means unknown, never old — a repair selecting
  // `< current` excludes it by SQL's own semantics, which is the intended
  // reading.
  warmedHostShellGeneration?: number;
  // Set only when the prerender server has concluded that a module-resolution
  // failure cannot be attributed to the card: the render failed on a missing
  // export, a re-render on a recycled pool failed the same way, and the pool
  // still could not be shown to have been on the shell being served. The
  // server holding both tokens is the one that can decide this, so it states
  // the conclusion rather than leaving every reader to re-derive it from the
  // four tokens above — a predicate duplicated at the write site would be a
  // second place for the presence rule to be got wrong.
  //
  // Absent means no verdict, never "attributable". A reader must require
  // presence before suppressing anything, for the same reason the warmed
  // tokens distinguish `null` from absence.
  // Which of this URL's row types the verdict covers, because one visit can
  // produce several and they fail independently. A card render can hit the
  // stale bundle while the file extraction beside it fails for reasons of its
  // own, and withholding both on one response-level flag would hide that
  // second, genuine failure.
  //
  // An empty array is not written: absence means no verdict, and a reader must
  // find its own row type listed before withholding anything.
  staleShellFailure?: ('instance' | 'file')[];
  // Set only when the prerender server has concluded that a render failed
  // because a fetch it made returned a gateway or network failure — a
  // balancer 502/503/504, a connection reset, or a body that is not the
  // content type the request asked for — rather than because the card is
  // broken. The document-loading path parses the balancer's HTML error page
  // as the card document and the resulting failure would otherwise be latched
  // as the card's verdict, serving 500 to every reader until an invalidation;
  // a network event that lasted milliseconds must not become a durable
  // statement about the card.
  //
  // Structurally identical to `staleShellFailure`, and read the same way: the
  // list of row types whose *own* failure was the gateway error (a visit
  // produces the instance and file rows independently and they fail for their
  // own reasons), an empty array is never written, and absence means no
  // verdict — a reader must find its own row type listed before withholding.
  gatewayFailure?: ('instance' | 'file')[];
  // The row types whose render failed transiently (`isTransientRenderError`:
  // a render timeout, an aborted prerender request, a gateway failure).
  // Unlike the two verdicts above it is stamped by the index and
  // prerendered-html writers from the error itself, not by the prerender
  // server, and it is withheld the same way. `transientRenderError` keeps what failed for an
  // operator, since a withheld row carries no `error_doc`.
  transientRenderFailure?: ('instance' | 'file')[];
  transientRenderError?: RenderErrorSummary;
  // A row is produced by two prerender visits (index + prerender-html),
  // each its own HTTP request. `requestId` always carries the index visit's
  // id and this always carries the prerender-html visit's, whichever table
  // the blob lands in. A split-pipeline write puts `requestId` on
  // `boxel_index.diagnostics` and this field on
  // `prerendered_html.diagnostics`; a fused pass produces one combined blob
  // — both ids, when each visit was its own HTTP request — which lands on
  // `boxel_index` and is projected as-is onto `prerendered_html`. Absent
  // for in-process callers.
  prerenderHtmlRequestId?: string;
  // Frontmatter YAML that wouldn't parse during file extraction. The row
  // still indexes (body-only); this is the only indexed signal that the
  // file's frontmatter — and anything it declared — was dropped. Merged in
  // by the file indexer from the extract response. Absent when the
  // frontmatter parsed (or there was none).
  frontmatterParseError?: FrontmatterParseError;
  // Skill frontmatter tools whose index-time schema generation failed. The
  // row still indexes (instructions plus the tools that did enrich); this is
  // the only indexed signal that a declared tool won't be callable. Merged
  // in by the file indexer from the extract response. Absent when every
  // declared tool enriched (or the file declared none).
  toolSchemaErrors?: ToolSchemaError[];
  // Per-visit client-side overhead of producing this row (file read, render
  // round-trip transport, post-render bookkeeping) — the index-job wall spent
  // on this row outside the server render. See `IndexVisitClientTimings`.
  // Omitted when nothing was measured (e.g. a resumed row promoted without a
  // fresh visit).
  indexVisitClientMs?: IndexVisitClientTimings;
  // When the index visit that produced the row began, before it read the file or
  // any linked card. `indexedAt` can't stand in for it: a buffered row is
  // stamped when its buffer flushes, up to a hundred visits later. Absent on a
  // row whose visit gave no output.
  visitStartedAt?: number;
  // `indexVisitClientMs.read` split into its spans. See
  // `IndexVisitReadTimings`. Omitted when the visit made no read.
  indexVisitReadMs?: IndexVisitReadTimings;
  // Set on a row the Node indexer computed. See `NodeIndexVisitTimings`.
  nodeVisit?: NodeIndexVisitTimings;
}

// Flatten a prerender `response.meta` block into the shape persisted to
// `*.diagnostics` columns. Keeps the rich host-side payload (from
// `meta.diagnostics`) at the top level and promotes the HTTP `requestId`
// alongside it for jsonb-path querying. Returns `undefined` when there's
// nothing to persist. Used by both the indexer (boxel_index rows) and the
// definition-lookup module-cache writer (modules rows).
export function flattenPrerenderMeta(
  meta: PrerenderResponseMeta | undefined,
): Diagnostics | undefined {
  if (!meta) return undefined;
  let diagnostics = meta.diagnostics ?? {};
  let hasRequestId = meta.requestId != null;
  let hasAny = Object.keys(diagnostics).length > 0 || hasRequestId;
  if (!hasAny) return undefined;
  return {
    ...diagnostics,
    ...(hasRequestId ? { requestId: meta.requestId } : {}),
  };
}

// The prerender-html-visit flavor of `flattenPrerenderMeta`, for blobs bound
// for `prerendered_html.diagnostics`: the visit's HTTP correlation id lands
// under `prerenderHtmlRequestId` rather than `requestId`, keeping the
// field-name → visit mapping constant across both diagnostics columns
// (`requestId` always names an index visit, `prerenderHtmlRequestId` always
// names a prerender-html visit).
export function flattenPrerenderHtmlVisitMeta(
  meta: PrerenderResponseMeta | undefined,
): Diagnostics | undefined {
  let flattened = flattenPrerenderMeta(meta);
  if (!flattened) return undefined;
  let { requestId, ...rest } = flattened;
  return {
    ...rest,
    ...(requestId != null ? { prerenderHtmlRequestId: requestId } : {}),
  };
}

export type AffinityType = 'realm' | 'user';

// Routing dimension orthogonal to `AffinityType`. Inside one
// realm affinity, calls are split into two queues (`file` for card
// renders via `prerenderVisit`, `module` for definition extractions
// via `prerenderModule`) so a file render blocked on a module can't
// starve the module that would unblock it. `command` is the only
// queue on user affinities — `runCommand` uses it and the split is
// a no-op there. Tabs themselves stay generic: any tab can serve
// any queue; the split only governs admission ordering.
export type PrerenderQueue = 'file' | 'module' | 'command';

export type AffinityArgs = {
  affinityType: AffinityType;
  affinityValue: string;
};

export type ModulePrerenderArgs = {
  affinityType: AffinityType;
  affinityValue: string;
  realm: string;
  url: string;
  auth: string;
  renderOptions?: RenderRouteOptions;
  // Renders in a tab that serves only renders that ask for this, so that what
  // the render does to its tab, such as `clearCache`, costs the realm's other
  // renders nothing.
  separateTab?: boolean;
  // Worker-job priority threaded through from the producer side.
  // Higher priority requests dequeue ahead of lower-priority pending
  // work on the prerender server (per-tab queues + per-affinity file-
  // admission semaphore + global render semaphore). No preemption: an
  // in-flight low-priority render runs to completion. Defaults to the
  // lowest tier (0) when absent.
  priority?: number;
};

// `url` is the definition's module and `name` the name it is exported as.
export type DefinitionIconPrerenderArgs = ModulePrerenderArgs & {
  name: string;
};

export type PrerenderCardArgs = ModulePrerenderArgs;

// Canonical ordering for the composite "visit" prerender. The server-side
// RenderRunner and the in-browser card-prerender component share this order
// so both code paths exercise passes identically.
export const VISIT_PASS_ORDER = [
  'fileExtract',
  'cardRender',
  'fileRender',
] as const;
export type VisitPass = (typeof VISIT_PASS_ORDER)[number];

// The consolidated visit splits along the search-doc/HTML seam into two
// visit types:
//
//   - 'index' — everything the search index needs: the file extract, the
//     card's meta (search doc / serialized / types / display names / deps)
//     and the icon render. Never runs the `html` route, never materializes
//     a format component via `getComponent`.
//   - 'prerender-html' — the `html` route per format (isolated, head,
//     atom, fitted, embedded) plus markdown, for both the card and the
//     file rendering of a URL. Produces no search-doc data.
//
// A visit with no `visitType` runs the union of both (the fused visit) —
// used by callers that want a complete render in one round-trip (e.g. the
// user-initiated prerender proxy).
export type PrerenderVisitType = 'index' | 'prerender-html';

export type PrerenderVisitArgs = {
  affinityType: AffinityType;
  affinityValue: string;
  realm: string;
  url: string;
  auth: string;
  // Selects which half of the bifurcated visit to run — see
  // PrerenderVisitType. Absent runs the fused union of both halves.
  visitType?: PrerenderVisitType;
  renderOptions?: RenderRouteOptions;
  // Inputs required only when the fileRender pass is requested
  fileData?: FileRenderArgs['fileData'];
  types?: string[];
  // Ancestor type chain (internalKeyFor form) driving the card's
  // fitted/embedded format renders in a 'prerender-html' visit. Supplied
  // by callers that already hold the chain (the indexing job passes the
  // index visit's `types` through); when absent the visit resolves the
  // chain itself via the types route.
  cardTypes?: string[];
  // Identifies the indexing batch this visit belongs to (CS-10758 step 3).
  // Required to honor `renderOptions.clearCache: true` on the prerender
  // server when another batch currently owns the affinity. Visits without
  // a batchId (e.g. user-initiated prerenders, cross-realm traffic) have
  // clearCache stripped whenever an active batch owns the affinity —
  // protecting the indexer's warm loader from being wiped by incidental
  // callers.
  batchId?: string;
  // Worker-job priority threaded through from the producer side. See
  // ModulePrerenderArgs for the contract.
  priority?: number;
  // `<jobId>.<reservationId>` of the indexing job that triggered this
  // visit. Threaded through to manager + prerender-server as
  // `x-boxel-job-id` so all three services tag their logs with
  // `[job: J.R]` — same substring already emitted by worker code,
  // making `{service=~"realm-server|worker|prerender|prerender-manager"}
  // |= "[job: J.R]"` a single reliable filter for "everything that
  // happened during this indexing job."
  jobId?: string;
  // Present when the caller wants the visit to capture declared captures
  // (`static captures`) on the same warm tab — the prerender-html
  // indexing pass sends this when it has a MediaCache to persist into. One
  // opt-in covers both of the URL's renderings: the card pass captures the
  // card class's roster, the file pass the FileDef family's, each keying
  // carry-forward on its own row's prior manifest inside. Only honored by
  // 'prerender-html' visits.
  captures?: DeclaredCaptureVisitArgs;
  // The realm view this visit renders against: one realm, with no commit to it
  // in between. A prerender tab keys what it may reuse across visits on this
  // rather than on `jobId` — cached link documents, resident instances,
  // in-render search results — so a scope must change whenever the view
  // could have. An index pass and the `prerender_html` job it spawns share
  // one while nothing else committed around the pass; otherwise each takes
  // its own (see `renderScopeFor`).
  renderScope?: string;
  // The card instance's stored bytes, for a visit whose caller already read
  // them. The card branch of the render route builds its model from these
  // instead of fetching the card's source for itself. Absent for any visit
  // with no read behind it — an on-demand `/render` of a live card — which
  // keeps fetching.
  cardSource?: CardSourceVisitArgs;
};

// A card instance's stored source, handed to a visit by a caller that has
// already read it, so the render need not read it again. The two header-derived
// values travel with the bytes because the card branch reads both off its own
// GET response when it makes one — the same reason the file-render stash
// carries the visit's realm (a render has no response header to learn it from).
export type CardSourceVisitArgs = {
  // The bytes exactly as stored, i.e. what an `Accept: card+source` GET of the
  // instance returns as its body.
  source: string;
  // What that GET's `x-boxel-realm-url` header would report.
  realmURL: string;
  // What `new Date(<last-modified header>).getTime()` would produce:
  // milliseconds since the epoch. `Reader#readFile` parses the same header into
  // seconds, so a caller holding a `FileRef` multiplies by 1000.
  lastModified: number;
  // The stored source of cards the render links to, keyed by the URL each
  // card's id resolves to (no `.json`), which the render builds them from rather than reading them
  // itself. Only the visitor's render carries these: it reads with no
  // session, and such a visitor may be granted a linked card's `read`
  // without its stored bytes.
  linked?: Record<string, string>;
  // The info of the card's realm, read by the index pass during the render
  // scope this visit belongs to, so the render need not read it again.
  realmInfo?: VisitRealmInfo;
};

// A realm's info as its `_info` answers it: the document's attributes, and
// what the response's `x-boxel-realm-public-readable` header says.
export type VisitRealmInfo = {
  info: RealmInfo;
  isPublic: boolean;
};

// Above this length a visit does not carry the card's source, and its render
// fetches for itself. The bytes ride the `prerender-visit` POST the caller
// already makes and then one CDP message to the page — both internal, and both
// replacing a balancer round-trip — but neither should grow without bound for a
// pathological instance. Counted in UTF-16 code units rather than encoded bytes:
// this is a ceiling on an alternative to work that happens anyway, not an
// accounting of the wire. Enforced both here and at the request boundary that
// receives the payload, so a producer that bypasses this helper is still bound.
export const MAX_STASHED_CARD_SOURCE_LENGTH = 1024 * 1024;

// Build the `cardSource` a visit carries, or `undefined` when this file's bytes
// should not travel — the file is not a card instance, or it exceeds the cap.
// Shared by the two indexing visit sites so one rule decides for both.
export function cardSourceForVisit({
  source,
  realmURL,
  lastModified,
  isCardInstance,
}: {
  source: string;
  realmURL: string;
  // Seconds since the epoch, as `Reader#readFile` reports it.
  lastModified: number;
  isCardInstance: boolean;
}): CardSourceVisitArgs | undefined {
  if (!isCardInstance || source.length > MAX_STASHED_CARD_SOURCE_LENGTH) {
    return undefined;
  }
  return { source, realmURL, lastModified: lastModified * 1000 };
}

// Inputs the declared-capture steps need from the indexing side:
// what the previous pass captured (so unchanged file-content-keyed slots can
// carry forward without re-rendering) and the source file's current
// realm_file_meta content hash to compare against. The content hash is the
// one file's; the prior manifests are per rendering — a URL's 'instance' and
// 'file' prerendered_html rows each carry their own — keyed by the same row
// type the storage layer speaks.
export type DeclaredCaptureVisitArgs = {
  contentHash?: string | null;
  priorManifests?: Partial<Record<'instance' | 'file', CaptureManifest>>;
};

export type DeclaredCaptureError = {
  name: string;
  message: string;
  // Wall-clock the engine spent on the render/capture attempt that failed
  // this slot. On a roster-level '*' entry (the capture step failed as a
  // unit — the roster read errored, or the step lost its timeout race)
  // this is the whole step's elapsed time, not one slot's share. Absent
  // when nothing rendered for the failure: the slot overflowed the capture
  // cap, or the persist step failed after a successful capture — the
  // capture's own time then rides the sibling timing entry.
  captureMs?: number;
  // How many consecutive prerender-html renders have failed this slot's
  // capture, maintained by the persist path from the prior row's recorded
  // errors. A successful capture of the slot ends the run by dropping its
  // error entry outright — which means a run also resets when the failing
  // name changes, so this is the per-name diagnostic term of the reconcile
  // sweep's bounded retry lane; the lane's convergence bound is the
  // row-level `captureFailureRenders` counter alongside it.
  consecutiveFailures?: number;
};

// One declared slot's outcome from the visit's capture step. A fresh capture
// carries `base64`; a carry-forward (`carriedForward: true`, file-content-
// keyed slot whose source bytes are unchanged) carries no bytes — the caller
// copies the prior manifest entry instead of persisting anything.
export type DeclaredCaptureResult = {
  name: string;
  specHash: string;
  // CSS px of the capture box; physical pixels are these × deviceScaleFactor.
  // Absent for a pdf capture, which has no raster geometry — `pageCount`
  // describes the paged document instead.
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  // Page count of a pdf capture; absent for raster output. The document's byte
  // size is derived from the persisted bytes, so it rides only on the manifest.
  pageCount?: number;
  contentType: string;
  outputType: CaptureOutputType;
  keyBy: 'generation' | 'file-content';
  useAsThumbnail?: boolean;
  // The name a pdf slot's document is saved under, as the roster resolved it
  // against this render's instance. Rides fresh and carried-forward results
  // alike, so a carried-forward entry still follows a rename.
  filename?: string;
  base64?: string;
  carriedForward?: boolean;
  // Wall-clock of the render + capture that produced this slot's bytes.
  // Slots captured from one shared format render each carry that render's
  // whole elapsed time (an upper bound on their own share); a render-based
  // slot's time is entirely its own. Absent on carry-forwards — nothing
  // rendered.
  captureMs?: number;
};

export interface DeclaredCaptureVisitResult {
  entries: DeclaredCaptureResult[];
  // Per-slot capture failures — the broken-links model: they never fail the
  // visit, the manifest just omits the name.
  errors?: DeclaredCaptureError[];
}

// The scope string both halves of a pass compute independently, from the queue
// job of the index pass — its own for the index visit, the spawning pass's for
// the prerender-html job that pass enqueued.
//
// A scope names a view of the realm that no commit moved, because a prerender
// tab reuses what it read under one scope without checking it again. Index
// passes of one realm run side by side, one per writer lane, so another
// writer's commit can move the view mid-pass. So `round` separates the reads
// a pass makes after that: a commit-time validation round re-visits under a
// scope of its own, which every tab it lands on treats as a new view. And a
// prerender-html job shares its spawning pass's scope only when nothing else
// committed around that pass (see `runPrerenderHtmlPass`); otherwise it keys
// on its own job.
//
// The pass's *generation* would read more naturally and is not sound: it is
// `current_generation + 1` computed at batch start and only committed by
// `done()`, so a pass that dies before finalizing leaves the row untouched and
// the next pass computes the same number — the same scope, for a realm whose
// files may have moved in between. A queue job id advances whatever happens.
//
// The residual is a retry of one job, which keeps its id across attempts: a
// write landing between a failed attempt and its retry can be reduced over from
// the earlier attempt's copies. That write enqueues its own pass, whose
// invalidation set covers the same rows under a scope of its own, so the window
// closes on the next pass rather than persisting.
export function renderScopeFor(
  realmURL: string,
  passJobId: number,
  round = 0,
): string {
  return round === 0
    ? `${realmURL}@${passJobId}`
    : `${realmURL}@${passJobId}~${round}`;
}

// Arguments for releasing an indexing batch's ownership of an affinity,
// called from `IndexRunner`'s `finally` blocks after a run completes.
// Clears the owner entry so the next batch can acquire it without a forced
// successor-replacement.
export type ReleaseBatchArgs = {
  batchId: string;
  affinityType: AffinityType;
  affinityValue: string;
};

// Each sub-field is populated only when the corresponding pass was requested.
// `pageUnusableError` is set ONLY when the page itself died mid-visit and
// remaining passes were short-circuited as a result — e.g. the page was
// evicted or window.onerror fired an unrecoverable error. Auth failures
// (401/403) do NOT set this field; they populate the per-pass `.error`
// instead, because the page is still healthy, just not authorized for the
// current caller.
export interface RenderVisitResponse {
  card?: RenderResponse;
  fileExtract?: FileExtractResponse;
  fileRender?: FileRenderResponse;
  pageUnusableError?: RenderError;
  // See ModuleRenderResponse.meta — server-observed timing breakdown
  // embedded in the response so the indexer can persist it to
  // `boxel_index.diagnostics`.
  meta?: PrerenderResponseMeta;
}

export type RunCommandArgs = {
  userId: string;
  auth: string;
  command: string;
  commandInput?: Record<string, any> | null;
  // Worker-job priority threaded through from the producer side. See
  // ModulePrerenderArgs for the contract.
  priority?: number;
  // Set for an automation run: the URL of the automation's realm. `auth` is
  // then the run's token alone, and the command runs on the realm's run
  // affinity (`realm:<url>#run:<userId>`) rather than the user's, in a tab
  // that serves runs of that realm and identity only (ADR 025 §1.2).
  runRealm?: string;
  // How long the command may run, in ms, in place of the render timeout.
  // Every layer between the caller and the tab widens its own timeout to
  // cover it, up to an automation run's longest time limit
  // (`MAX_RUN_SECONDS`).
  timeoutMs?: number;
  // How long the command may wait for a tab, in ms. A command that gets no
  // tab in that time answers with `tabWait` instead of running. An automation
  // run gives what is left of its time limit: a script that starts past it
  // couldn't run anyway.
  tabWaitMs?: number;
};

export type RunCommandResponse = {
  status: 'ready' | 'error' | 'unusable';
  cardResultString?: string | null;
  error?: string | null;
  // Set on a command that got no tab within its `tabWaitMs`, and so never
  // ran. `heldByAnotherRun` is true for an automation run whose tab another
  // run of the same realm and identity held, and false when the prerender
  // server had no tab free for the command.
  tabWait?: { waitedMs: number; heldByAnotherRun: boolean };
  // Set on an automation run's `ready` answer when the host's automation
  // tool reported, through the tab's run channel, how the run's script
  // ended with every write it made staged: `complete` (it finished) or
  // `waiting` (it sent its AI requests as a batch). The rest of the answer
  // is what the page shows, which page code in the tab can write; this is
  // not. The worker commits the run's writes, or keeps them for the run's
  // next pass, only when this matches the outcome (ADR 025 §1.4).
  scriptEnded?: 'complete' | 'waiting';
  // Server-observed timing meta — same channel as the visit /
  // module responses. Unused by most callers (command results
  // aren't persisted to `boxel_index`), but attached uniformly so
  // `Prerenderer.decorateRenderErrorsWithTimings` can stamp it
  // without a special-case for commands.
  meta?: PrerenderResponseMeta;
};

// The individual capture overrides shared by the singular spec and each batch
// entry. All fields optional and JSON-serializable.
export type CaptureRequestOverrides = {
  // CSS-pixel render viewport applied via `page.setViewport` before the render
  // settles, then restored so pooled pages don't leak the size into later index
  // prerenders.
  viewport?: { width: number; height: number };
  // Puppeteer device scale factor (1 = CSS px, 2 = retina). Multiplies the
  // PNG's physical pixel dimensions without changing the reported CSS dims.
  deviceScaleFactor?: number;
  // Capture the full scrollable document rather than just the viewport. Mutually
  // exclusive with `clip`.
  fullPage?: boolean;
  // CSS-pixel region to capture, passed straight to `page.screenshot`. Its
  // extent is bounded by the same caps as the viewport (and must sit within
  // the viewport when one is given). Mutually exclusive with `fullPage`. A
  // batch entry may set `clip: null` to drop a batch-wide clip default (the
  // only "back to no clip" spelling an object-valued field has); it elides
  // away after the merge, so a normalized spec never carries null.
  clip?: { x: number; y: number; width: number; height: number } | null;
  // CSS selector for a single element to capture — an element-handle
  // capture of the first match, tightly cropped to its box. Mutually
  // exclusive with `clip` and `fullPage` (an element capture honors
  // neither). The selector is bounded in length; the capture path resolves it
  // with `document.querySelector`, so a non-CSS (e.g. XPath-shaped) string is a
  // named capture error rather than a wrong crop. A batch entry may set
  // `target: null` to drop a batch-wide target default, the same "back to no
  // target" spelling `clip` has; it elides away after the merge.
  target?: string | null;
  // Fixed-size parent box (CSS px) the card renders into. `fitted` fills a
  // parent-owned box rather than the viewport, so it needs this to lay out
  // and fire its `@container fitted-card` queries. Required for fitted
  // captures and refused for isolated/embedded (enforced by the shared
  // capture-spec parse on both request surfaces). The capture is sized to the
  // envelope, so a batch of differing envelopes yields differently-sized PNGs
  // off one render.
  envelope?: { width: number; height: number };
  // Output encoding of the capture. `png` (the default, elided from the
  // canonical form) and `pdf` are the values the engine honors; the roster
  // reserves `jpeg`/`webp` for the encode legs the capture engine grows next,
  // and the shared parse refuses those values by name until it does. Part of
  // the ledger identity — two encodings of one render are two cache entries.
  type?: CaptureOutputType;
  // CSS media the render settles under before capture. `screen` (the
  // default, elided) is the rendering every capture has always captured;
  // `print` — refused by the shared parse until the engine emulates it —
  // engages the card's print CSS. Part of the ledger identity.
  media?: CaptureMedia;
};

// One entry in a batch capture: a name plus the same per-capture overrides. An
// entry's fields override the singular spec fields, which act as batch-wide
// defaults.
export type CaptureRequestEntry = CaptureRequestOverrides & {
  name: string;
};

// Optional per-capture overrides for a capture render. All fields are
// JSON-serializable so this rides through the worker queue on
// `CaptureArgs`. Bounds are enforced by the shared strict parse in
// `capture-spec.ts` before the job is enqueued (both the realm-server POST
// body and the prerender server's capture route run it); the capture path
// (`runCapture`) treats these as already-validated but still rejects
// the mutually-exclusive `fullPage` + `clip` combination defensively and
// bounds a fullPage capture's document extent, which no parse can know.
//
// When `captures` is present the render is captured once per entry (after a
// single settle); each entry's overrides win over the singular fields. When it
// is absent the singular fields describe a single capture.
export type CaptureRequestSpec = CaptureRequestOverrides & {
  captures?: CaptureRequestEntry[];
};

// OnDemandCaptureFormat is defined (with its runtime const + guard) in
// `capture-spec.ts`, re-exported from this module, and imported at the top of
// this file for the types below.

export type CapturePrerenderArgs = {
  realm: string;
  url: string;
  auth: string;
  format: OnDemandCaptureFormat;
  // Optional per-capture overrides (viewport, scale, fullPage, clip).
  captureSpec?: CaptureRequestSpec;
  // Render-route options for the capture. Three fields are read:
  // `loaderEpoch` synchronizes the pooled tab's module graph to the realm's
  // current timeline, exactly as an indexing visit's `renderOptions` do; and
  // `fileRender` with its `fileDefCodeRef` makes `url` a file, which is
  // extracted and rendered through that FileDef instead of the card branch.
  renderOptions?: RenderRouteOptions;
  // Worker-job priority threaded through from the producer side. See
  // ModulePrerenderArgs for the contract.
  priority?: number;
  // Worker-job identity (`jobId.reservationId`), forwarded by the remote
  // prerenderer as the `x-boxel-job-id` header so manager and
  // prerender-server logs for this render join back to the worker job.
  // Ignored by in-process prerenderers.
  jobId?: string;
};

// One captured artifact in a capture response. `deviceScaleFactor` is the
// scale the render ran at, so a consumer can reconstruct physical vs CSS
// pixel dimensions for raster output.
export type CaptureResult = {
  name: string;
  base64: string;
  // CSS dimensions of a raster capture; absent for pdf output, which has no
  // single pixel extent — `pageCount` describes it instead.
  width?: number;
  height?: number;
  deviceScaleFactor: number;
  // Page count of a pdf capture; absent for raster output.
  pageCount?: number;
};

export type CapturePrerenderResponse = {
  status: 'ready' | 'error' | 'unusable';
  // Present on every ready response (a single entry named "default" when the
  // request used the singular fields); error and unusable responses carry
  // none. The top-level `base64`/`width`/`height` mirror `captures[0]` for
  // back-compat with the shipped host tool and the staging capture command,
  // which read the singular fields.
  captures?: CaptureResult[];
  base64?: string;
  width?: number;
  height?: number;
  // The encoding of `base64` (and every entry in `captures` — a response is
  // one encoding throughout). The engine produces `image/png` and
  // `application/pdf`; the type is the full output union so the persist and
  // serving paths discriminate on it rather than assuming an image.
  contentType?: CaptureContentType;
  error?: string | null;
  meta?: PrerenderResponseMeta;
};

export interface Prerenderer {
  prerenderModule(args: ModulePrerenderArgs): Promise<ModuleRenderResponse>;
  prerenderVisit(args: PrerenderVisitArgs): Promise<RenderVisitResponse>;
  runCommand(args: RunCommandArgs): Promise<RunCommandResponse>;
  // Optional: supported by server-side prerenderers that implement
  // `clearCache` batch ownership (CS-10758 step 3). Callers should probe
  // before invoking since not every Prerenderer implementation participates
  // in ownership tracking (e.g. test stubs, remote variants on older servers).
  releaseBatch?(args: ReleaseBatchArgs): Promise<void>;
  // Optional: capture a settled card render to a PNG. Optional so test
  // stubs and older Prerenderer implementations are not forced to
  // implement it; the capture worker task
  // (`runtime-common/tasks/capture.ts`) probes for this method at
  // runtime and surfaces a useful error if the configured prerenderer
  // doesn't support it.
  prerenderCapture?(
    args: CapturePrerenderArgs,
  ): Promise<CapturePrerenderResponse>;
  // Optional for the same reason: render the icon a definition declares,
  // without a card of that type.
  prerenderDefinitionIcon?(
    args: DefinitionIconPrerenderArgs,
  ): Promise<DefinitionIconRenderResponse>;
}

export type RealmAction = 'read' | 'write' | 'realm-owner' | 'assume-user';

export interface RealmPermissions {
  [username: string]: RealmAction[];
}

export { Deferred } from './deferred.ts';
export {
  CardError,
  isCardError,
  formattedError,
  type SerializedError,
  type RenderErrorSummary,
  renderErrorSummary,
  isTransientRenderError,
  markVisitRequestFailure,
  isVisitRequestFailure,
  type CardErrorJSONAPI,
  type CardErrorsJSONAPI,
  isCardErrorJSONAPI,
  clampSerializedError,
  coerceErrorMessage,
  stringifyErrorForLog,
  sanitizeForJsonb,
  mergeErrorDetail,
  mergeErrorsByGeneration,
  ERROR_DOC_MAX_BYTES,
  ERROR_DOC_MAX_ADDITIONAL_ERRORS,
} from './error.ts';
export {
  fileSizeLimitFor,
  validateByteLength,
  validateWriteSize,
  writeSizeTypeOf,
} from './write-size-validation.ts';
export {
  computeContentHash,
  computeContentHashFromRanges,
  isSampledContentHash,
  CONTENT_HASH_WHOLE_LIMIT_BYTES,
  CONTENT_HASH_HEAD_BYTES,
  CONTENT_HASH_TAIL_BYTES,
} from './content-hash.ts';
export { uint8ArrayToBase64 } from './base64.ts';
export type { FileSizeLimits } from './write-size-validation.ts';
export {
  isSplicedSource,
  splice,
  streamSpliced,
  wholeFile,
  wholeText,
} from './spliced-content.ts';
export type {
  FileSegment,
  SpliceEdit,
  SpliceSegment,
  SplicedSource,
  TextSegment,
} from './spliced-content.ts';

export interface ResourceObject {
  type: string;
  attributes?: Record<string, any>;
  relationships?: Record<string, any>;
  meta?: Record<string, any>;
}

export interface ResourceObjectWithId extends ResourceObject {
  id: string;
}

export interface DirectoryEntryRelationship {
  links: {
    related: string;
  };
  meta: FileMeta | DirectoryMeta;
}

export interface FileMeta {
  kind: 'file';
  lastModified: number | null;
  resourceCreatedAt?: number;
}

export interface DirectoryMeta {
  kind: 'directory';
}

export interface RealmCards {
  url: string | null;
  realmInfo: RealmInfo;
  cards: CardDef[];
}

// TODO should we use the secure form once we start letting lid's drive the id
// on the server? address in CS-8343
export { v4 as uuidv4 } from '@lukeed/uuid'; // isomorphic UUID's using Math.random
import { realmConfigHrefFor, type LocalPath } from './paths.ts';
import { realmConfigCardURL } from './host-routes.ts';
import type { CardTypeFilter, Query, EveryFilter } from './query.ts';
import { Loader } from './loader.ts';
export * from './frontmatter-parse.ts';
export * from './http-range.ts';
export * from './paths.ts';
export * from './directory-view-refresher.ts';
export * from './realm-client.ts';
export * from './realm-operations.ts';
export * from './published-realm-url.ts';
export * from './realm-index-card.ts';
export * from './cached-fetch.ts';
export * from './definition-builder.ts';
export * from './definition-lookup.ts';
export * from './loader-epoch.ts';
export * from './definitions.ts';
export type { JsonValue } from './json-validation.ts';
// The client side of the envelope — the bucket a caller invokes through, the
// batch builder, and the transport interface the host implements. Exported
// from the barrel rather than from the `card-operations` entry because a card
// module is one of its callers and the barrel is what a card module can
// import; it reaches neither bxl nor a realm, so nothing here costs a consumer
// the typecheck program the note below is about.
export * from './card-operations/client.ts';
// An operation's label rules and the name it is shown under without one, for
// every place that presents an operation to a person and for the authoring
// decorator that checks a label where it is written. Plain string handling,
// reaching neither bxl nor a realm.
export * from './card-operations/label.ts';
// The directory a declared create stores its cards in, and the rules it is
// held to, for the authoring decorator that checks a declaration where it is
// written. Plain string handling over the path specifier, reaching neither bxl
// nor a realm.
export * from './card-operations/create-placement.ts';
// The capability check's wire shapes and its cap, for the same reason and on
// the same terms: a card asking `@context.canInvoke` or `@context.keyReadiness`
// holds these and nothing
// else, and this module reaches neither bxl nor a realm. The check itself does
// both, and stays behind the `card-operations` entry.
export { CAPABILITY_CHECK_CAP } from './card-operations/capability-wire.ts';
export type {
  CapabilityAnswer,
  CapabilityCheck,
  GrantedPathsAnswer,
  GrantedPathsCheck,
  KeyReadiness,
} from './card-operations/capability-wire.ts';
// Only the lowered *shapes*, not the pass that produces them: lowering reaches
// `@cardstack/bxl` for the program canonicalizer, and a barrel re-export would
// pull bxl's sources into the typecheck program of every package that imports
// anything from runtime-common. A caller that runs the pass imports
// `@cardstack/runtime-common/card-operations` directly and takes that cost on
// purpose.
export type * from './card-operations/types.ts';
// The compiled-policy cache reaches bxl only through a specifier TypeScript
// cannot follow, so exporting it from the barrel costs no consumer that
// typecheck program. The realm server announces other realms' index moves to
// it through `noteRealmIndexMoved`.
export {
  noteRealmIndexMoved,
  realmPolicyRef,
} from './card-operations/policy.ts';
export type {
  CompiledOperationGrant,
  CompiledPolicyPredicate,
  CompiledPolicyRule,
  CompiledRealmPolicy,
} from './card-operations/policy.ts';
export * from './query-canonicalization.ts';
export * from './searchable-routes.ts';
export * from './catalog.ts';
export * from './commands.ts';
export * from './realm-identifiers.ts';
export * from './realm-prefixes.ts';
export * from './bfm-card-references.ts';
export * from './markdown-headings.ts';
export * from './metadata-vocabularies.ts';
export * from './bfm-math-render.ts';
export * from './bfm-mermaid-render.ts';
export * from './constants.ts';
export * from './helpers/const.ts';
export * from './document.ts';
export * from './matrix-constants.ts';
export * from './dashboard-state.ts';
export * from './session-token.ts';
export * from './matrix-client.ts';
export * from './anonymous-access.ts';
export * from './anonymous-rate-limiter.ts';
export * from './publicly-readable-prerender.ts';
export * from './rate-limit-store.ts';
export * from './queue.ts';
export * from './host-shell-generation.ts';
export * from './job-utils.ts';
export * from './prerender-html-reconcile.ts';
export * from './media-cache.ts';
export * from './media-cache-serving.ts';
export * from './capture-perf.ts';
export * from './capture-spec.ts';
export * from './capture-disposition.ts';
export * from './capture-url-token.ts';
export * from './diagnostic-session.ts';
export * from './render-session.ts';
export * from './command-session.ts';
export * from './run-token.ts';
export * from './expression.ts';
export * from './searchable-parity.ts';
export * from './infer-content-type.ts';
export * from './index-query-engine.ts';
export * from './index-writer.ts';
export * from './index-structure.ts';
export { fetchDefinitionIconFingerprint } from './definition-icons.ts';
export * from './db.ts';
export * from './tasks/index.ts';
export * from './worker.ts';
export * from './stream.ts';
export * from './realm.ts';
export type { AnonymousCaller, AnonymousCount } from './anonymous-admission.ts';
export * from './realm-index-updater.ts';
export * from './fetcher.ts';
export * from './test-waiters.ts';
export * from './scoped-css.ts';
export * from './scoped-css-gc.ts';
export * from './html-utils.ts';
export * from './utils.ts';
export * from './authorization-middleware.ts';
export * from './resource-types.ts';
export * from './prerender-headers.ts';
export * from './lint-headers.ts';
export * from './query.ts';
export * from './query-signature.ts';
export * from './instance-filter-matcher.ts';
export * from './search-utils.ts';
export type { CrossRealmReader } from './realm-index-query-engine.ts';
export * from './search-shape.ts';
export * from './search-resource-helpers.ts';
import type { SearchEntryScope } from './search-entry.ts';

export * from './search-entry.ts';
export * from './search-bounds.ts';
export * from './link-shape-policy.ts';
export * from './ttl-response-cache.ts';
export * from './card-document-cache.ts';
export * from './request-timings.ts';
export * from './write-timing.ts';
export * from './prerendered-html-format.ts';
export * from './call-api-key-kind.ts';
export * from './call-api-body-kinds.ts';
export * from './query-field-utils.ts';
export * from './relationship-utils.ts';
export * from './formats.ts';
export * from './dependency-tracker.ts';
export * from './github-submissions.ts';
export { getCreatedTime } from './file-meta.ts';
export { mergeRelationships } from './merge-relationships.ts';
export { makeLogDefinitions, logger, reapplyLogLevels } from './log.ts';
export { Loader };
export {
  fetchWithTransientRetry,
  isRetryableStatus,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
} from './loader.ts';
export {
  cardTypeDisplayName,
  cardTypeIcon,
  getFieldIcon,
} from './helpers/card-type-display-name.ts';
export * from './helpers/ensure-extension.ts';
export { getCardDirectoryName } from './helpers/card-directory-name.ts';
export {
  sanitizeHeadHTML,
  sanitizeHeadHTMLToString,
  findDisallowedHeadTags,
} from './helpers/sanitize-head-html.ts';
export * from './url.ts';
export * from './render-route-options.ts';
export * from './publishability.ts';
export * from './pr-manifest.ts';
export * from './file-def-code-ref.ts';
export * from './policy-file-def.ts';

import {
  hasExecutableExtension,
  trimExecutableExtension,
} from './constants.ts';
// Extensions covered by the realm-wide pre-warm sweep that primes the
// modules cache before the visit loop. This is an optimization, not a
// correctness gate: a `.ts` / `.js` file CAN host a `CardDef`
// (e.g. command-input cards), and if pre-warm misses one the on-demand
// `lookupDefinition` cache read-through fires a `prerenderModule` for
// it during the visit. The PagePool's tab-materialization for
// module/command callers makes that on-demand path safe (the sub-
// prerender gets its own tab instead of queueing behind the render
// that triggered it). Restricting the sweep to `.gts` / `.gjs` — where
// cards live almost exclusively in practice — avoids paying the
// prerender cost on every index for a file type that rarely contains
// card definitions.
export const cardExtensions = ['.gts', '.gjs'];
export { createResponse } from './create-response.ts';

export * from './db-queries/db-types.ts';
export * from './db-queries/realm-metadata-queries.ts';
export * from './db-queries/realm-permission-queries.ts';
export * from './db-queries/session-room-queries.ts';
export * from './db-queries/realm-event-room-queries.ts';
export * from './db-queries/realm-event-watcher-queries.ts';
export * from './realm-event-watcher-copy.ts';
export * from './db-queries/user-queries.ts';
export * from './send-event.ts';

// From https://github.com/iliakan/detect-node
export const isNode =
  Object.prototype.toString.call((globalThis as any).process) ===
  '[object process]';

export {
  BOXEL_OPERATIONS_EXT,
  SupportedMimeType,
  isJsonContentType,
} from './supported-mime-type.ts';
export {
  VirtualNetwork,
  type ResponseWithNodeStream,
} from './virtual-network.ts';
export { RealmAuthDataSource } from './realm-auth-data-source.ts';

export type {
  Kind,
  RealmAdapter,
  RealmEventDelivery,
  FileRef,
  RealmIndexCounts,
  RealmHostURL,
  RealmInfo,
  TokenClaims,
  RealmSession,
} from './realm.ts';

export * from './code-ref.ts';
export * from './command-parsing-utils.ts';
export * from './serializers/index.ts';
export * from './host-routing-validation.ts';
export * from './host-routes.ts';
export * from './host-route-resolver.ts';
export * from './host-route-address.ts';
export * from './host-route-link.ts';
export * from './host-route-lookups.ts';
export * from './host-route-canonical-address.ts';
export * from './route-pattern.ts';
export * from './path-specifier.ts';

export type {
  CardDocument,
  SingleCardDocument,
  SingleFileMetaDocument,
  CardCollectionDocument,
  FileMetaCollectionDocument,
  EntryCollectionDocument,
  EntrySingleDocument,
  EntryIncludedResource,
  SearchEntryResults,
} from './document-types.ts';
export type {
  CardResource,
  FileMetaResource,
  ModuleResource,
  CardResourceMeta,
  ResourceID,
  Meta,
  Saved,
  Relationship,
  CardFields,
  LooseLinkableResource,
} from './resource-types.ts';
export {
  isCardDocument,
  isCardCollectionDocument,
  isSingleCardDocument,
  isSingleFileMetaDocument,
  isFileMetaCollectionDocument,
  isEntryCollectionDocument,
  isEntrySingleDocument,
  isCardDocumentString,
} from './document-types.ts';
export {
  isMeta,
  isCardResource,
  isModuleResource,
  isRelationship,
} from './resource-types.ts';

export type { JWTPayload } from './realm-auth-client.ts';
export { sanitizeHtml } from './dompurify-runtime.ts';

export { getPlural } from './pluralize-runtime.ts';

import type { CardDef } from '@cardstack/base/card-api';
import type { RealmInfo } from './realm.ts';
import type { QueryResultsMeta } from './index-query-engine.ts';

export interface MatrixCardError {
  id?: string;
  error: Error;
}

export function isMatrixCardError(
  maybeError: any,
): maybeError is MatrixCardError {
  return (
    typeof maybeError === 'object' &&
    'error' in maybeError &&
    maybeError.error instanceof Error
  );
}

export type CreateNewCard = (
  ref: CodeRef,
  relativeTo: RealmResourceIdentifier | URL | undefined,
  opts?: {
    isLinkedCard?: boolean;
    doc?: LooseSingleCardDocument;
    realmURL?: URL;
    localDir?: LocalPath;
  },
) => Promise<string | undefined>;

interface CardChooserOpts {
  offerToCreate?: {
    ref: CodeRef;
    relativeTo: RealmResourceIdentifier | URL | undefined;
    realmURL: URL | undefined;
  };
  createNewCard?: CreateNewCard;
  consumingRealm?: URL;
  preselectConsumingRealm?: boolean;
  /**
   * When true, the realm scope is fixed to consumingRealm and the user
   * cannot broaden it via the realm picker. Use for fields that must
   * reference cards within the consuming realm (e.g. RoutingRuleField).
   */
  lockConsumingRealm?: boolean;
  preselectedCardUrls?: string[];
}

export interface CardChooser {
  chooseCard(
    query: CardChooserQuery,
    opts?: CardChooserOpts & { multiSelect?: boolean },
  ): Promise<undefined | string | string[]>;
}

export interface FileChooserOpts {
  fileType?: CodeRef;
  fileTypeName?: string;
  // Equality constraints on indexed file fields (e.g. `{ kind: 'skill' }`),
  // narrowing the chooser beyond the file type.
  fileFieldFilter?: Record<string, unknown>;
}

export interface FileChooser {
  chooseFile<T>(
    opts?: FileChooserOpts & { multiSelect?: boolean },
  ): Promise<undefined | T | T[]>;
}

export async function chooseCard(
  query: CardChooserQuery,
  opts: CardChooserOpts & {
    multiSelect: true;
    preselectedCardTypeQuery?: Query;
  },
): Promise<undefined | string[]>;
export async function chooseCard(
  query: CardChooserQuery,
  opts?: CardChooserOpts & {
    multiSelect?: false;
    preselectedCardTypeQuery?: Query;
  },
): Promise<undefined | string>;
export async function chooseCard(
  query: CardChooserQuery,
  opts?: CardChooserOpts & {
    multiSelect?: boolean;
    preselectedCardTypeQuery?: Query;
  },
): Promise<undefined | string | string[]> {
  let here = globalThis as any;
  if (!here._CARDSTACK_CARD_CHOOSER) {
    throw new Error(
      `no cardstack card chooser is available in this environment`,
    );
  }
  let chooser: CardChooser = here._CARDSTACK_CARD_CHOOSER;

  return await chooser.chooseCard(query, opts);
}

export async function chooseFile<T extends FileDef>(
  opts: FileChooserOpts & { multiSelect: true },
): Promise<undefined | T[]>;
export async function chooseFile<T extends FileDef>(
  opts?: FileChooserOpts & { multiSelect?: false },
): Promise<undefined | T>;
export async function chooseFile<T extends FileDef>(
  opts?: FileChooserOpts & { multiSelect?: boolean },
): Promise<undefined | T | T[]> {
  let here = globalThis as any;
  if (!here._CARDSTACK_FILE_CHOOSER) {
    throw new Error(
      `no cardstack file chooser is available in this environment`,
    );
  }
  let chooser: FileChooser = here._CARDSTACK_FILE_CHOOSER;

  return await chooser.chooseFile<T>(opts);
}

import type { CardErrorJSONAPI } from './error.ts';
import type { SingleCardDocument } from './document-types.ts';
export type AutoSaveState = {
  isSaving: boolean;
  hasUnsavedChanges: boolean;
  lastSaved: number | undefined;
  lastSaveError: CardErrorJSONAPI | Error | undefined;
  lastSavedErrorMsg: string | undefined;
};
export type getCard<T extends CardDef | FileDef = CardDef> = (
  parent: object,
  id: () => string | undefined,
  opts?: { type?: StoreReadType },
) => // This is a duck type of the CardResource
{
  id: string | undefined;
  card: T | undefined;
  cardError: CardErrorJSONAPI | undefined;
  isLoaded: boolean;
  autoSaveState: AutoSaveState | undefined;
};
export type getCardCollection<T extends CardDef = CardDef> = (
  parent: object,
  ids: () => string[] | undefined,
) => // This is a duck type of the CardResource
{
  ids: string[] | undefined;
  cards: T[];
  cardErrors: CardErrorJSONAPI[];
  isLoaded: boolean;
};
// Generic over `CardDef | FileDef` (defaulting to `CardDef`) to match the
// resource backing it — `StoreService.getSearchResource`, `SearchResource`, and
// `getSearch` are all `<T extends CardDef | FileDef = CardDef>`. A file-typed
// search (`getCards<FileDef>(...)`) is then `FileDef`-typed end to end instead
// of a `CardDef[]` the caller has to cast.
export type getCards<T extends CardDef | FileDef = CardDef> = (
  parent: object,
  getQuery: () => Query | undefined,
  getRealms?: () => string[] | undefined,
  opts?: {
    isLive?: true;
    doWhileRefreshing?: (() => void) | undefined;
  },
) => // This is a duck type of the SearchResource
{
  instances: T[];
  instancesByRealm: { realm: string; cards: T[] }[];
  isLoading: boolean;
  meta: QueryResultsMeta;
};

export interface CreateOptions {
  realm?: string;
  localDir?: LocalPath;
  relativeTo?: RealmResourceIdentifier | URL | undefined;
  // When `true`, the card write tells the realm not to block on the realm's
  // in-flight incremental indexing before responding — it indexes the write
  // deferred and answers from the serialized document instead of reading it
  // back out of the index (see SKIP_INDEX_WAIT_HEADER). Defaults to false
  // (wait), which is the synchronous-indexing contract every existing caller
  // relies on. The writer's own next card read still waits on the deferred
  // job (card reads drain the requester's own writes); what goes eventually-
  // consistent is search — _search/_federated-search have no such drain —
  // plus other users' sessions and anonymous readers. Only the save path
  // (store.add → persistAndUpdate) honors this; create()/copy ignore it.
  skipIndexWait?: boolean;
}

export interface AddOptions extends CreateOptions {
  doNotPersist?: boolean;
  doNotWaitForPersist?: boolean;
}

export type StoreReadType = 'card' | 'file-meta';

// What each read type yields. `peek`/`get` derive their instance type from the
// `type` they are handed, so a file read is `FileDef`-typed without the caller
// naming a type and a card read cannot be mis-asserted as a file.
export interface InstanceForReadType {
  card: CardDef;
  'file-meta': FileDef;
}

// What each search scope yields, for the same reason: the element type follows
// the runtime `scope` rather than a caller-supplied type parameter.
export interface ElementForScope {
  cards: CardDef;
  files: FileDef;
  all: CardDef | FileDef;
}

export interface Store {
  save(id: string): void;
  create(
    doc: LooseSingleCardDocument,
    opts?: CreateOptions,
  ): Promise<string | CardErrorJSONAPI>;
  // Hydrates, persists, and waits for the write to land — so this is the one
  // that can answer with a persistence error.
  add<T extends CardDef>(
    instanceOrDoc: T | LooseSingleCardDocument,
    opts?: CreateOptions,
  ): Promise<T | CardErrorJSONAPI>;
  // Hydrates into the store and stops there. No request is made, so there is
  // no persistence outcome to report.
  addWithoutPersisting<T extends CardDef>(
    instanceOrDoc: T | LooseSingleCardDocument,
    opts?: CreateOptions,
  ): Promise<T>;
  // Hydrates and starts the write, without waiting for it. The outcome lands
  // on the auto-save state for `id`, not on this call.
  addWithoutWaiting<T extends CardDef>(
    instanceOrDoc: T | LooseSingleCardDocument,
    opts?: CreateOptions,
  ): Promise<T>;
  peek<K extends StoreReadType = 'card'>(
    id: string,
    opts?: { type?: K },
  ): InstanceForReadType[K] | CardErrorJSONAPI | undefined;
  peekError(
    id: string,
    opts?: { type?: StoreReadType },
  ): CardErrorJSONAPI | undefined;
  get<K extends StoreReadType = 'card'>(
    id: string,
    opts?: { type?: K },
  ): Promise<InstanceForReadType[K] | CardErrorJSONAPI>;
  // `skipIndexWait` answers once the removal is durable rather than once it is
  // indexed, with the same trade `CreateOptions.skipIndexWait` describes.
  delete(id: string, opts?: { skipIndexWait?: boolean }): Promise<void>;
  patch(
    id: string,
    patchData: PatchData,
    opts?: { doNotPersist?: boolean; clientRequestId?: string },
  ): Promise<CardDef | CardErrorJSONAPI | undefined>;
  // `scope` pins which rows the search returns and drives the element type:
  // 'files' → `FileDef[]`, 'all' → `(CardDef | FileDef)[]`, and 'cards' (or
  // omitted) → `CardDef[]`. When omitted the scope is inferred from the filter —
  // an untyped query defaults to 'cards'. Prefer passing it explicitly over
  // shaping the filter to coax a scope. Note: 'all' returns a card's instance
  // row *and* its dual-indexed `.json` file row, so an untyped `scope: 'all'`
  // search yields each card twice unless the caller dedups
  // (e.g. `excludeCardInstanceFileRows()`).
  //
  // The element type follows the runtime `scope` argument rather than a free
  // caller-supplied type parameter, so a file-scoped search is `FileDef`-typed
  // without a cast and a card-scoped search cannot be mis-asserted as files.
  search<S extends SearchEntryScope = 'cards'>(
    query: Query,
    realmURLs?: string[],
    opts?: { scope?: S },
  ): Promise<ElementForScope[S][]>;
  getSaveState(id: string): AutoSaveState | undefined;
}

export type CardChooserQuery = Query & {
  filter?: CardTypeFilter | EveryFilter;
};

export interface CardCreator {
  create(
    ref: CodeRef,
    relativeTo: RealmResourceIdentifier | URL | undefined,
    opts?: {
      realmURL?: URL;
      doc?: LooseSingleCardDocument;
    },
  ): Promise<string>;
}

// The transport an operation is carried out over, as a card module reaches it.
//
// A card declares and invokes its operations from `@cardstack/base/operations`,
// which loads inside a card module — where there is no service to inject and no
// fetch that carries the caller's session. So the host registers the one
// implementation here on the way up, the same way it registers the realm
// subscription and the choosers above it, and a call reads it back through this
// function.
//
// In node there is nothing to register: an operation invoked from a card is a
// request from a session, and the realm carries out a batch it is sent rather
// than one it sends itself. So this refuses outright rather than no-opping —
// there is no partial behavior to fall back to, and a silent no-op would turn a
// write nobody performed into a call that appeared to succeed.
export function getOperationsTransport(): OperationsTransport {
  let here = globalThis as any;
  if (!here._CARDSTACK_OPERATIONS_TRANSPORT) {
    throw new Error(
      `no operations transport is available in this environment: an operation is carried out over its realm's HTTP endpoint, which the host supplies`,
    );
  }
  return here._CARDSTACK_OPERATIONS_TRANSPORT as OperationsTransport;
}

export interface RealmSubscribe {
  subscribe(realmURL: string, cb: (ev: RealmEventContent) => void): () => void;
}

export function subscribeToRealm(
  realmURL: string,
  cb: (ev: RealmEventContent) => void,
): () => void {
  let here = globalThis as any;
  if (!here._CARDSTACK_REALM_SUBSCRIBE) {
    console.warn(
      `subscribeToRealm: no subscription handler registered for ${realmURL}; callbacks will never fire`,
    );
    // eventually we'll support subscribing to a realm in node since this will
    // be how realms will coordinate with one another, but for now do nothing
    return () => {
      /* do nothing */
    };
  } else {
    let realmSubscribe: RealmSubscribe = here._CARDSTACK_REALM_SUBSCRIBE;
    return realmSubscribe.subscribe(realmURL, (ev) => {
      cb(ev);
    });
  }
}

export interface SearchQuery {
  instances: CardDef[];
  isLoading: boolean;
}

export interface CopyCardsWithCodeRef {
  sourceCard: CardDef;
  codeRef?: ResolvedCodeRef; // if provided the card will point to a new code ref
}

// Whether a pass over `urls` has to ask the prerender tab it lands on to drop
// its loader. Only a change to an executable can make an evaluated module
// graph describe something other than what is on disk, so only an executable
// in the set answers yes.
//
// The tab-local drop is not the whole of the mechanism, and is not what makes
// a module change safe: the realm's loader epoch is re-minted by the same
// condition and threaded on every render, which resets every tab holding a
// superseded graph rather than only the one this pass's first visit reaches.
// This stays as the reset for that one tab. Both readers call this same
// predicate — `IndexWriter` to decide whether to mint, `IndexRunner` to decide
// whether to arm — so the two cannot disagree about whether the pass changed a
// module, and a change to what counts as executable moves both at once.
//
// The epoch is per realm and a tab's evaluated graph is not: a tab affine to
// one realm holds the base realm's modules too, and a base-realm write moves
// only the base realm's epoch. What covers that is the deploy, not indexing.
// A deployed realm's base modules only change by releasing, the prerender
// fleet recycles its browsers whenever the host-shell token changes, and that
// token is the digest of the host's `index.html`, which carries the build's
// own version — so no release leaves a tab holding modules from the one
// before it.
export function passInvalidatesExecutables(urls: Iterable<string>): boolean {
  for (let url of urls) {
    if (hasExecutableExtension(url)) {
      return true;
    }
  }
  return false;
}

// Whether an incremental index that invalidated `invalidations` may change
// the routes a realm serves. The stored route tree changes only when the
// index changes realm.json, under its file URL or its card URL, or a module,
// since a module change may change a route type's fields (ADR 036 §1.5).
// The index validates the routes again on this answer, and the app reads
// them again on it, so the two agree on which indexes leave the tree as it
// was.
export function invalidationsMayChangeHostRoutes(
  realmURL: URL,
  invalidations: Iterable<string>,
): boolean {
  let realmConfigHrefs = new Set([
    realmConfigHrefFor(realmURL),
    realmConfigCardURL(realmURL).href,
  ]);
  for (let href of invalidations) {
    if (realmConfigHrefs.has(href) || hasExecutableExtension(href)) {
      return true;
    }
  }
  return false;
}

export function hasCardExtension(path: string): boolean {
  for (let extension of cardExtensions) {
    if (path.endsWith(extension)) {
      return true;
    }
  }
  return false;
}

export function internalKeyFor(
  ref: CodeRef,
  relativeTo: RealmResourceIdentifier | URL | undefined,
  virtualNetwork: VirtualNetwork,
): string {
  return internalKeyOf(ref, (module) => {
    let resolved = virtualNetwork.resolveURL(module, relativeTo).href;
    // Use the prefix form (e.g. @cardstack/catalog/foo) as the canonical
    // internal key when a registered prefix mapping matches
    return virtualNetwork.unresolveURL(trimExecutableExtension(rri(resolved)));
  });
}

export function codeRefFromInternalKey(
  internalKey: string | null | undefined,
): ResolvedCodeRef | undefined {
  if (!internalKey) {
    return;
  }
  if (internalKey.includes('/fields/')) {
    return;
  }
  if (internalKey.endsWith('/ancestor')) {
    return;
  }
  let lastSlash = internalKey.lastIndexOf('/');
  if (lastSlash <= 0 || lastSlash === internalKey.length - 1) {
    return;
  }
  return {
    module: internalKey.slice(0, lastSlash) as RealmResourceIdentifier,
    name: internalKey.slice(lastSlash + 1),
  };
}

export function splitStringIntoChunks(str: string, maxSizeKB: number) {
  const maxSizeBytes = maxSizeKB * 1024;
  let chunks = [];
  let startIndex = 0;
  while (startIndex < str.length) {
    // Calculate the end index of the chunk based on byte length
    let endIndex = startIndex;
    let byteLength = 0;
    while (endIndex < str.length && byteLength < maxSizeBytes) {
      let charCode = str.charCodeAt(endIndex);
      // we use this approach so that we can have an isomorphic means of
      // determining the byte size for strings, as well as, using Blob (in the
      // browser) to calculate string byte size is pretty expensive
      byteLength += charCode < 0x0080 ? 1 : charCode < 0x0800 ? 2 : 3;
      endIndex++;
    }
    let chunk = str.substring(startIndex, endIndex);
    chunks.push(chunk);
    startIndex = endIndex;
  }
  return chunks;
}

export function uint8ArrayToHex(uint8: Uint8Array) {
  return Array.from(uint8)
    .map((i) => i.toString(16).padStart(2, '0'))
    .join('');
}

export function unixTime(epochTimeMs: number) {
  return Math.floor(epochTimeMs / 1000);
}

// A local id is a client-minted token for an instance that has not yet been
// saved to a realm — it is neither a URL nor a prefix-form RRI. Both remote
// forms are syntactically distinguishable (URLs start with `http`, prefix-form
// RRIs start with `@`), so this needs no VirtualNetwork: identifiers are
// canonical RRI by the time they reach here.
export function isLocalId(id: string) {
  return !id.startsWith('http') && !isPrefixForm(id);
}

export function isBrowserTestEnv() {
  return typeof window !== 'undefined' && Boolean((globalThis as any).QUnit);
}

export * from './search-results-component.ts';
export { isBotTriggerEvent } from './bot-trigger.ts';
export {
  assertIsBotCommandFilter,
  isBotCommandFilter,
  type BotCommandFilter,
  type BotCommandMatrixFilter,
} from './bot-command.ts';
export * from './policy-share-audit.ts';
export * from './realm-history.ts';
export * from './realm-history-status.ts';
export * from './automation-runs.ts';
export * from './automation-change-events.ts';
export * from './automation-run-events.ts';
export * from './automation-run-charge.ts';
export * from './automation-run-command.ts';
export * from './automation-run-telemetry.ts';
export * from './ai-batches.ts';
export * from './automation-files.ts';
export * from './automation-storage-charge.ts';
export * from './file-traffic-charge.ts';
